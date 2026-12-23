# Agens container image. Built from this repository's own source; it holds no
# instance config, role or credentials. Mount points: README.md "Run the image".
# Release: .github/workflows/image.yml. Smoke test: scripts/image-smoke.sh.

# Node 24 (Active LTS), Debian slim, pinned by index digest. Bump the tag and
# digest together.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node

FROM node AS build
WORKDIR /opt/agens
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node
# The bash tool's sandbox (bubblewrap, socat, ripgrep: README.md "Bash tool") and the tools a script in it uses.
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap socat ripgrep ca-certificates curl git jq \
    sqlite3 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /opt/agens
COPY --from=build /opt/agens/package.json ./
COPY --from=build /opt/agens/node_modules ./node_modules
COPY --from=build /opt/agens/dist ./dist
# The default home for state_path. Mount a persistent volume here.
RUN install -d -o node -g node -m 0700 /var/lib/agent
USER node
ENTRYPOINT ["node", "/opt/agens/dist/cli.js"]
CMD ["serve", "--config", "/etc/agent/config.json"]
