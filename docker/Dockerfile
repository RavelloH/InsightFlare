# InsightFlare on one server: workerd runs the same build as on Cloudflare, and
# SQLite takes the place of D1. Prototype, see docker/README.md.
#
# Build from the repository root:
#   docker build -f docker/Dockerfile -t insightflare .

ARG NODE_VERSION=26.15.1
ARG WORKERD_VERSION=1.20261229.1

FROM cloudflare/workerd:${WORKERD_VERSION} AS workerd

# The output is the same for every processor, so it is built only once.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /src
ENV CI=true HUSKY=0
RUN npm install --global pnpm@10.33.0
COPY . .
RUN pnpm install --frozen-lockfile
ARG COMMIT_SHA=
RUN COMMIT_SHA=$COMMIT_SHA pnpm exec tsx scripts/build.ts --target local --skip-prebuild

FROM node:${NODE_VERSION}-bookworm-slim
ENV NODE_ENV=production
COPY --from=workerd /usr/local/bin/workerd /usr/local/bin/workerd
# workerd refuses to start without certificates, and the slim image has none.
COPY --from=workerd /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /src/dist /app/dist
COPY migrations /app/migrations
COPY scripts/docker /app/docker
# The commands "backup" and "restore".
RUN chmod +x /app/docker/backup.mjs /app/docker/restore.mjs \
  && ln -s /app/docker/backup.mjs /usr/local/bin/backup \
  && ln -s /app/docker/restore.mjs /usr/local/bin/restore \
  && mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s CMD ["node", "/app/docker/health.mjs"]
# Not an entry point, so that "run ... restore" takes its place.
CMD ["node", "/app/docker/start.mjs"]
