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

# krepis-agent, the ACP connector src/plan.ts runs as `krepis-agent <model>`. connector/package-lock.json pins it and
# every dependency; KREPIS_AGENT_SHA256 is the release tarball's sha256. The check ties that sha256 to the lockfile's
# sha512, which npm ci then enforces on the bytes it installs. Bump the tag, the sha256 and the lockfile together
# (README.md "Run the image").
FROM node AS connector
ARG KREPIS_AGENT_SHA256=9c91b5e48ada697cbca344de664a31000ed219c1398188b7e755368bde5709f7
WORKDIR /opt/krepis-agent
COPY connector/package.json connector/package-lock.json ./
RUN node -e "const {createHash} = require('node:crypto'); \
      const pin = require('./package-lock.json').packages['node_modules/krepis-agent']; \
      fetch(pin.resolved).then(async (r) => { if (!r.ok) throw new Error('krepis-agent download: HTTP ' + r.status); \
        const b = Buffer.from(await r.arrayBuffer()); \
        const sha256 = createHash('sha256').update(b).digest('hex'); \
        const sha512 = 'sha512-' + createHash('sha512').update(b).digest('base64'); \
        if (sha256 !== process.env.KREPIS_AGENT_SHA256 || sha512 !== pin.integrity) \
          throw new Error('krepis-agent tarball does not match its pins: sha256 ' + sha256); })" \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node
# The bash tool's sandbox (bubblewrap, socat, ripgrep: README.md "Bash tool") and the tools a script in it uses.
# openssh-client: `wiki consolidate` and `wiki publish-expert` push over SSH when the wiki's remote takes only a
# deploy key (README.md "Shared wiki"); the key is the operator's, mounted only where those commands run.
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap socat ripgrep ca-certificates curl git jq \
    openssh-client sqlite3 && rm -rf /var/lib/apt/lists/*
# gitleaks scans the pages a wiki consolidation is about to push (README.md "Shared wiki"). Bump the version and
# the release tarball's sha256 together.
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_SHA256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
RUN curl -fsSL -o /tmp/gitleaks.tar.gz \
      "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz" \
    && echo "${GITLEAKS_SHA256}  /tmp/gitleaks.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/gitleaks.tar.gz -C /usr/local/bin gitleaks && rm /tmp/gitleaks.tar.gz
# Fixed commands for counts an agent reports, so each count is made the same way every time (README.md "Bash tool").
COPY --chmod=0755 tools/merged-prs /usr/local/bin/merged-prs
# The connector before the Agens layers, so a rebuild of Agens alone reuses it.
COPY --from=connector /opt/krepis-agent /opt/krepis-agent
RUN ln -s /opt/krepis-agent/node_modules/.bin/krepis-agent /usr/local/bin/krepis-agent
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
