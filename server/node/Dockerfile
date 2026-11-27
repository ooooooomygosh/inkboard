# The Worker's scheduled job as a small Node container. Build context: server/
#   docker build -f node/Dockerfile -t inkboard-cron .
FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY shared ./shared
COPY node ./node
RUN node node/build.mjs && node --test node/*.test.mjs

FROM node:24-bookworm-slim
ENV NODE_ENV=production TZ=UTC HEALTH_FILE=/tmp/inkboard-cron-health.json
WORKDIR /app
COPY --from=build /src/node/dist/inkboard-cron.mjs /src/node/health.mjs ./
USER node
HEALTHCHECK --interval=60s --timeout=10s --start-period=30s --retries=2 CMD ["node", "/app/health.mjs"]
CMD ["node", "/app/inkboard-cron.mjs"]
