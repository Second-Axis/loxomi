# Throwaway SSH test machine for LM's remote machines feature (docs/REMOTE-MACHINES.md).
# Node and npm are present (LM's web UI needs them); Bun and LM are not, so the
# first connect exercises the confirmed setup. Key-only login for user "lm";
# the public key is mounted at run time, so no key is ever baked into the image.
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server curl unzip tar procps lsof ca-certificates git \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --shell /bin/bash lm \
 && mkdir -p /run/sshd /home/lm/.ssh /home/lm/projects/demo \
 && echo "# demo project" > /home/lm/projects/demo/README.md \
 && chown -R lm:lm /home/lm && chmod 700 /home/lm/.ssh \
 && printf '%s\n' \
    'PasswordAuthentication no' 'KbdInteractiveAuthentication no' 'PermitRootLogin no' \
    'PubkeyAuthentication yes' 'AllowTcpForwarding yes' 'AllowStreamLocalForwarding yes' \
    'AuthorizedKeysFile /etc/ssh/lm_authorized_keys' 'ClientAliveInterval 15' \
    > /etc/ssh/sshd_config.d/lm.conf
EXPOSE 22
# The mounted key is copied with sshd's required ownership and mode, then sshd runs in the foreground.
CMD ["/bin/sh", "-c", "install -m 0644 -o root -g root /keys/authorized_keys /etc/ssh/lm_authorized_keys && ssh-keygen -A && exec /usr/sbin/sshd -D -e"]
