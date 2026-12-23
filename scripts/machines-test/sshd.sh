#!/bin/sh
# Start or stop a throwaway SSH test machine for LM's remote machines feature.
#   scripts/machines-test/sshd.sh up [DIR]     build the image, run the container on
#                                              127.0.0.1:${LM_TEST_SSH_PORT:-2222}, write DIR/ssh_config
#   scripts/machines-test/sshd.sh rekey [DIR]  give the running machine new host keys (a changed host key)
#   scripts/machines-test/sshd.sh down [DIR]   remove the container and DIR
#
# LM_TEST_SSH_KIND picks the machine:
#   keys (default)  Node.js and npm present, key-only login with DIR/id_ed25519, its host key
#                   recorded in DIR/known_hosts and StrictHostKeyChecking yes (task 23's machine).
#   bare            nothing but openssh-server (no Node.js, npm, Bun, curl, unzip, git), password-only
#                   login for "lm" (the password is in DIR/password, mode 0600, or LM_TEST_SSH_PASSWORD),
#                   key login through ~/.ssh/authorized_keys once a key is installed there, and an
#                   empty DIR/known_hosts, so the first connection meets an unknown host key. The
#                   ssh_config offers only DIR/unused_ed25519, a key the machine does not accept.
#                   LM_TEST_SSH_OFFLINE=1: the machine can't reach the internet (no DNS, the npm
#                   registry resolves to itself). LM_TEST_SSH_DISK_MB=N: its home is an N MB tmpfs.
#
# Use it with: LM_SSH_CONFIG=DIR/ssh_config lm machines add lm-test
# The ssh_config uses its own known_hosts and key, and IdentityAgent none, so the owner's
# ~/.ssh/config, keys, known_hosts and agent are never used. Host keys stay verified.
set -eu
action=${1:-up}
dir=${2:-${TMPDIR:-/tmp}/lm-machines-test}
port=${LM_TEST_SSH_PORT:-2222}
name=${LM_TEST_SSH_CONTAINER:-lm-machines-test}
kind=${LM_TEST_SSH_KIND:-keys}
here=$(cd "$(dirname "$0")" && pwd)
case "$kind" in
  keys) image=lm-machines-test:1; dockerfile=$here/Dockerfile ;;
  bare) image=lm-machines-test-bare:1; dockerfile=$here/Dockerfile.bare ;;
  *) echo "LM_TEST_SSH_KIND must be keys or bare" >&2; exit 2 ;;
esac

wait_sshd() {
  i=0
  until ssh-keyscan -T 2 -p "$port" -t ed25519 127.0.0.1 2>/dev/null | grep -q ssh-ed25519; do
    i=$((i+1)); [ $i -lt 30 ] || { echo "sshd did not start" >&2; exit 1; }; sleep 1
  done
}

case "$action" in
  up)
    mkdir -p "$dir" && chmod 700 "$dir"
    docker build -q -t "$image" -f "$dockerfile" "$here" >/dev/null
    docker rm -f "$name" >/dev/null 2>&1 || true
    if [ "$kind" = keys ]; then
      mkdir -p "$dir/keys"
      [ -f "$dir/id_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -C lm-machines-test -f "$dir/id_ed25519"
      cp "$dir/id_ed25519.pub" "$dir/keys/authorized_keys"
      docker run -d --name "$name" -p "127.0.0.1:$port:22" -v "$dir/keys:/keys:ro" "$image" >/dev/null
      wait_sshd
      # Record the container's key once, from the container itself, then verify it on every connection.
      docker exec "$name" cat /etc/ssh/ssh_host_ed25519_key.pub | awk -v p="$port" '{print "[127.0.0.1]:" p " " $1 " " $2}' > "$dir/known_hosts"
      cat > "$dir/ssh_config" <<CFG
Host lm-test
  HostName 127.0.0.1
  Port $port
  User lm
  IdentityFile $dir/id_ed25519
  IdentitiesOnly yes
  IdentityAgent none
  UserKnownHostsFile $dir/known_hosts
  GlobalKnownHostsFile /dev/null
  StrictHostKeyChecking yes
CFG
    else
      mkdir -p "$dir/secrets" && chmod 700 "$dir/secrets"
      if [ -n "${LM_TEST_SSH_PASSWORD:-}" ]; then printf '%s' "$LM_TEST_SSH_PASSWORD" > "$dir/password"
      elif [ ! -f "$dir/password" ]; then printf 'lmt-%s' "$(od -An -N9 -tx1 /dev/urandom | tr -d ' \n')" > "$dir/password"; fi
      chmod 600 "$dir/password"
      cp "$dir/password" "$dir/secrets/password"
      [ -f "$dir/unused_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -C lm-machines-test-unused -f "$dir/unused_ed25519"
      set --
      [ -n "${LM_TEST_SSH_OFFLINE:-}" ] && set -- "$@" --dns 127.0.0.1 --add-host registry.npmjs.org:127.0.0.1
      [ -n "${LM_TEST_SSH_DISK_MB:-}" ] && set -- "$@" --tmpfs "/home/lm:rw,exec,size=${LM_TEST_SSH_DISK_MB}m,mode=0755"
      docker run -d --name "$name" -p "127.0.0.1:$port:22" -v "$dir/secrets:/secrets:ro" "$@" "$image" >/dev/null
      wait_sshd
      rm -f "$dir/secrets/password"
      : > "$dir/known_hosts"
      cat > "$dir/ssh_config" <<CFG
Host lm-test
  HostName 127.0.0.1
  Port $port
  User lm
  IdentityFile $dir/unused_ed25519
  IdentitiesOnly yes
  IdentityAgent none
  UserKnownHostsFile $dir/known_hosts
  GlobalKnownHostsFile /dev/null
CFG
    fi
    echo "$dir/ssh_config"
    ;;
  rekey)
    docker exec "$name" sh -c 'rm -f /etc/ssh/ssh_host_* && ssh-keygen -A >/dev/null && kill -HUP 1'
    sleep 1
    wait_sshd
    docker exec "$name" cat /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $1 " " $2}'
    ;;
  down)
    docker rm -f "$name" >/dev/null 2>&1 || true
    rm -rf "$dir"
    ;;
  *) echo "usage: $0 up|rekey|down [DIR]" >&2; exit 2 ;;
esac
