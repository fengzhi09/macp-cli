FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    openssh-server \
  && rm -rf /var/lib/apt/lists/* \
  && rm -f /etc/ssh/ssh_host_* \
  && mkdir -p /run/sshd \
  && chmod 0755 /run/sshd \
  && usermod -p '*' -s /bin/bash node \
  && install -d -m 755 -o node -g node /home/node/.codex /home/node/.config /home/node/.cache \
  && printf 'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"\n' > /etc/environment \
  && printf '%s\n' \
    'Port 22' \
    'PermitRootLogin no' \
    'PasswordAuthentication no' \
    'KbdInteractiveAuthentication no' \
    'PubkeyAuthentication yes' \
    'AuthenticationMethods publickey' \
    'AllowUsers node' \
    'AuthorizedKeysFile .ssh/authorized_keys' \
    'PermitEmptyPasswords no' \
    'PermitUserEnvironment no' \
    'StrictModes yes' \
    'UsePAM yes' \
    'PrintMotd no' \
    'X11Forwarding no' \
    'AllowTcpForwarding yes' \
    'GatewayPorts no' \
    'ClientAliveInterval 30' \
    'ClientAliveCountMax 3' \
    'SetEnv PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' \
    > /etc/ssh/sshd_config.d/00-orca.conf

ARG NPM_REGISTRY=https://registry.npmjs.org
RUN npm install -g --registry="$NPM_REGISTRY" --no-audit --no-fund @openai/codex@0.177.3 && codex --version && npm cache clean --force

COPY orca-docker-ssh-entrypoint /usr/local/bin/orca-docker-ssh-entrypoint
RUN chmod 0755 /usr/local/bin/orca-docker-ssh-entrypoint

EXPOSE 22

ENTRYPOINT ["/usr/local/bin/orca-docker-ssh-entrypoint"]
CMD ["/usr/sbin/sshd", "-D", "-e"]
