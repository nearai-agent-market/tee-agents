# Build after scripts/install-check-tools.sh; pin the final resulting image digest.
FROM node@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
WORKDIR /opt/tee-agents
RUN apt-get update && apt-get install -y --no-install-recommends docker.io iptables util-linux \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY deploy/worker/init-network.sh /opt/tee-agents/bin/init-worker-network
COPY deploy/worker/entrypoint.sh /opt/tee-agents/bin/worker-entrypoint
COPY deploy/control/entrypoint.sh /opt/tee-agents/bin/control-entrypoint
COPY .tools/bin/restic /usr/local/bin/restic
# Exported build contexts may have private host modes. Keep immutable code owned
# by root, but readable/traversable by the unprivileged service process.
RUN chmod -R u=rwX,go=rX /opt/tee-agents/src \
    && chmod 0644 /opt/tee-agents/package.json /opt/tee-agents/package-lock.json \
    && chmod 0755 /usr/local/bin/restic /opt/tee-agents/bin/init-worker-network /opt/tee-agents/bin/worker-entrypoint /opt/tee-agents/bin/control-entrypoint
USER 1000:1000
ENTRYPOINT ["node", "src/services/worker-main.ts"]
