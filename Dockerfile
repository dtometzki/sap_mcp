# syntax=docker/dockerfile:1
# Image für MCP-Server und Web-App. Die Basis bringt Node.js, Chromium und dessen
# Systembibliotheken mit; die Version muss zu "playwright" in package-lock.json passen.
ARG PLAYWRIGHT_VERSION=1.61.1

FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/mcp/package.json packages/mcp/
COPY packages/web/package.json packages/web/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM build AS prune
RUN npm prune --omit=dev --no-audit --no-fund \
 && rm -rf packages/*/src packages/*/tsconfig*.json packages/*/dist/*.test.* tests

FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble AS runtime
ENV NODE_ENV=production \
    SAP_STATE_PATH=/data/mcp/session.json \
    SAP_ATTACHMENT_DIR=/data/attachments \
    SAP_WEB_DATA_DIR=/data/web
# Läuft als UID/GID 1000 (Benutzer "ubuntu" im Basis-Image), damit Bind-Mounts wie der
# Anhangordner dem typischen Host-Benutzer gehören. Daten liegen in Volumes unter /data.
RUN install -d -m 0700 -o 1000 -g 1000 /data /data/mcp /data/web /data/attachments
WORKDIR /app
COPY --from=prune --chown=root:root /app /app
USER 1000:1000
ENV HOME=/home/ubuntu
VOLUME ["/data"]
CMD ["node", "dist/web/main.js"]
