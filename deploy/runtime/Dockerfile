# Build from the repository root after scripts/prepare-runtime.sh.
# This image is the untrusted agent boundary; trusted services run elsewhere.
FROM node@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
WORKDIR /opt/tee-agents
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/tee-agents/browsers
RUN node node_modules/playwright-core/cli.js install --with-deps chromium
COPY src/browser ./src/browser
COPY src/core ./src/core
COPY deploy/runtime/browser-mcp /opt/tee-agents/bin/browser-mcp
COPY .tools/runtime/opencode /usr/local/bin/opencode
RUN chmod 0755 /usr/local/bin/opencode /opt/tee-agents/bin/browser-mcp \
    && test "$(opencode --version)" = 'opencode v2.6.7'
USER 1000:1000
WORKDIR /workspace
ENTRYPOINT ["opencode"]
