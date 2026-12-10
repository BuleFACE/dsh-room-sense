FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json tsconfig*.json ./
COPY packages ./packages
COPY scripts ./scripts
RUN npm ci --no-audit --no-fund && npm run build && mkdir -p /app/vault && chown node:node /app/vault && chmod 700 /app/vault
USER node
ENV RS_HOST=0.0.0.0
EXPOSE 8090
HEALTHCHECK --interval=20s --timeout=5s --start-period=15s --retries=3 CMD ["node","scripts/probe.mjs","/healthz"]
CMD ["node","--import","tsx","packages/room-sense/src/main.ts"]
