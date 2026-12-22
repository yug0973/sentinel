# syntax=docker/dockerfile:1
#
# One image for every Sentinel process (§11.5). Fly process groups run it
# with different commands:
#
#   api         node apps/api/dist/main.js          (default; also serves the dashboard)
#   dispatcher  node apps/dispatcher/dist/main.js
#   worker      node apps/worker/dist/main.js
#   notifier    node apps/notifier/dist/main.js
#   release     node packages/db/dist/cli/migrate.js  (migrations, before new machines start)
#
# Build context: the repository root.

FROM node:22-alpine AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 PNPM_HOME=/pnpm
RUN corepack enable
WORKDIR /repo

# Everything built from source, then node_modules rebuilt with production
# dependencies only.
FROM base AS build
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store
RUN pnpm build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    find . -name node_modules -type d -prune -exec rm -rf {} + \
    && pnpm install --frozen-lockfile --prod --offline --store-dir /pnpm/store

FROM node:22-alpine
ENV NODE_ENV=production \
    WEB_DIST_DIR=/app/apps/web/dist
WORKDIR /app
COPY --from=build --chown=node:node /repo/package.json /repo/pnpm-workspace.yaml ./
COPY --from=build --chown=node:node /repo/node_modules ./node_modules
COPY --from=build --chown=node:node /repo/packages ./packages
COPY --from=build --chown=node:node /repo/apps ./apps
# Public CA certificates for verifying hosted Postgres over TLS (docs/DEPLOY.md).
COPY --from=build --chown=node:node /repo/deploy/certs ./certs
# Runs every process in one container (render.yaml).
COPY --from=build --chown=node:node /repo/deploy/render ./render
USER node
EXPOSE 3000
CMD ["node", "apps/api/dist/main.js"]
