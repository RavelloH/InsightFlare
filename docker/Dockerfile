# InsightFlare on one server: workerd runs the same build as on Cloudflare, and
# SQLite takes the place of D1. Experimental, see docker/README.md.
#
# Build from the repository root:
#   docker build -f docker/Dockerfile -t insightflare .

# Parts of workerd that this image needs are experimental and may change with
# any version: run the E2E tests against the image before raising one of the
# versions below. Dependabot raises them, and CI then runs those tests.

FROM cloudflare/workerd:1.20261229.1@sha256:fafc10c0ba1101a8a7c11dcea81496206c7b38dc61a3cec114b11b6816fc5997 AS workerd

# The output is the same for every processor, so it is built only once.
FROM --platform=$BUILDPLATFORM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
WORKDIR /src
ENV CI=true HUSKY=0
RUN npm install --global pnpm@10.33.0
COPY . .
RUN pnpm install --frozen-lockfile
ARG COMMIT_SHA=
RUN COMMIT_SHA=$COMMIT_SHA pnpm exec tsx scripts/build.ts --target local --skip-prebuild

FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
LABEL org.opencontainers.image.source=https://github.com/RavelloH/InsightFlare
ENV NODE_ENV=production
COPY --from=workerd /usr/local/bin/workerd /usr/local/bin/workerd
# workerd refuses to start without certificates, and the slim image has none.
COPY --from=workerd /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /src/dist /app/dist
RUN rm -r /app/dist/client/assets
COPY migrations /app/migrations
COPY docker/runtime /app/runtime
COPY LICENSE /app/licenses/InsightFlare
# The commands "backup" and "restore".
RUN chmod +x /app/runtime/backup.mjs /app/runtime/restore.mjs \
  && ln -s /app/runtime/backup.mjs /usr/local/bin/backup \
  && ln -s /app/runtime/restore.mjs /usr/local/bin/restore \
  && cp /usr/share/common-licenses/Apache-2.0 /app/licenses/workerd \
  && mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s CMD ["node", "/app/runtime/health.mjs"]
# Not an entry point, so that "run ... restore" takes its place.
CMD ["node", "/app/runtime/start.mjs"]
