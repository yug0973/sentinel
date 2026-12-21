# syntax=docker/dockerfile:1
# Build context: repository root (see docker-compose.yml).

FROM node:22-alpine AS deploy
RUN corepack enable
WORKDIR /repo
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY tools/probe-target ./tools/probe-target
RUN pnpm --filter @sentinel/probe-target deploy --prod /app

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deploy --chown=node:node /app ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --retries=10 \
  CMD wget -qO- http://127.0.0.1:8080/__health >/dev/null || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.ts", "--port", "8080"]
