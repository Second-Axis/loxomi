#!/bin/sh
# Host-local connector secret setup. Run on the home machine:
#   sh packages/remote/scripts/connector-secret.sh
# Creates ~/.loxomi/remote/connector.secret (0600) on first setup, or the
# file named by REMOTE_CONNECTOR_SECRET_FILE (the connector's own setting), keeps a
# valid existing one, and prints ONLY its SHA-256 (the relay's secretSha256).
# Any failure prints a reason on stderr, exits non-zero and prints no hash.
# It never follows a symlink, never overwrites or repairs an existing file,
# and never prints the secret itself.
set -eu
umask 077
f="${REMOTE_CONNECTOR_SECRET_FILE:-${HOME:?HOME is not set}/.loxomi/remote/connector.secret}"
case $f in /*) ;; *) printf 'connector-secret: %s\n' "REMOTE_CONNECTOR_SECRET_FILE must be an absolute path" >&2; exit 1 ;; esac
dir=$(dirname "$f")
fail() { printf 'connector-secret: %s\n' "$1" >&2; exit 1; }

# The secret is sent as a bearer and hashed exactly as stored, so it must be
# one token: no whitespace, no trailing newline, at least 32 characters.
valid_text() {
  case $1 in '' | *[!A-Za-z0-9+/=_-]*) return 1 ;; esac
  [ "${#1}" -ge 32 ]
}

[ -L "$dir" ] && fail "$dir is a symlink; left untouched"
mkdir -p "$dir" || fail "cannot create $dir"
{ [ -d "$dir" ] && [ ! -L "$dir" ] && [ -O "$dir" ]; } || fail "$dir must be a directory you own"

if [ -L "$f" ]; then
  fail "$f is a symlink; left untouched"
elif [ ! -e "$f" ]; then
  tmp=$(mktemp "$dir/.connector.secret.XXXXXX") || fail "cannot create a temporary file in $dir"
  trap 'rm -f "$tmp"' EXIT
  raw=$(openssl rand -base64 48) || fail "secret generation failed; nothing was created"
  s=$(printf '%s' "$raw" | tr -d '\n')
  [ "${#s}" -eq 64 ] && valid_text "$s" || fail "secret generation produced unexpected output; nothing was created"
  printf '%s' "$s" >"$tmp" || fail "cannot write the secret; nothing was created"
  # A hard link is created atomically and never replaces an existing path.
  ln "$tmp" "$f" 2>/dev/null || fail "$f appeared during setup; left untouched"
  rm -f "$tmp"
  trap - EXIT
fi

# Validate (new or existing) without modifying it.
{ [ -f "$f" ] && [ ! -L "$f" ] && [ -O "$f" ]; } || fail "$f must be a regular file you own; left untouched"
perms=$(ls -ln "$f" | cut -c5-10)
[ "$perms" = "------" ] || fail "$f must not be readable by group or others (chmod 600 it yourself); left untouched"
s=$(cat "$f") || fail "cannot read $f"
bytes=$(wc -c <"$f" | tr -d ' ')
{ valid_text "$s" && [ "$bytes" = "${#s}" ]; } || fail "$f is empty or not a single-line token; left untouched"
[ ! -L "$f" ] || fail "$f changed during setup; left untouched"

if command -v shasum >/dev/null 2>&1; then h=$(shasum -a 256 <"$f") || fail "hashing failed"
else h=$(sha256sum <"$f") || fail "hashing failed"; fi
h=${h%% *}
case $h in *[!0-9a-f]* | '') fail "hashing produced unexpected output" ;; esac
[ "${#h}" -eq 64 ] || fail "hashing produced unexpected output"
printf '%s\n' "$h"
