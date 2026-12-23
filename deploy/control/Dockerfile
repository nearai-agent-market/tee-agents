# Build after scripts/install-check-tools.sh; approve the resulting immutable digest.
FROM node@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
WORKDIR /opt/tee-agents
# Restic uses the OS trust store; Node's bundled certificates do not cover it.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates util-linux \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY deploy/control/entrypoint.sh /opt/tee-agents/bin/control-entrypoint
COPY .tools/bin/restic /usr/local/bin/restic
# Exported build contexts may have private host modes. Keep immutable code owned
# by root, but readable/traversable by the unprivileged service process.
RUN chmod -R u=rwX,go=rX /opt/tee-agents/src \
    && chmod 0644 /opt/tee-agents/package.json /opt/tee-agents/package-lock.json \
    && chmod 0755 /usr/local/bin/restic /opt/tee-agents/bin/control-entrypoint
USER 1000:1000
ENTRYPOINT ["node", "src/services/control-env.ts"]
