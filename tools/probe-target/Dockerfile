# syntax=docker/dockerfile:1
# Build context: repository root (see docker-compose.yml).

FROM node:22-alpine AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY tools/probe-target ./tools/probe-target
# This package's production dependencies only, exactly as locked.
RUN pnpm install --filter @sentinel/probe-target --prod --frozen-lockfile

FROM node:22-alpine
ENV NODE_ENV=production
# The whole workspace: node_modules here are links into the root's store.
COPY --from=build --chown=node:node /repo /app
WORKDIR /app/tools/probe-target
USER node
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --retries=10 \
  CMD wget -qO- http://127.0.0.1:8080/__health >/dev/null || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.ts", "--port", "8080"]
