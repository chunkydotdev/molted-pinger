# Pinned to an exact patch. Bump it on purpose, not by accident.
FROM node:24.22.1-alpine

ENV NODE_ENV=production \
    PINGER_HOST=0.0.0.0 \
    PINGER_PORT=8377 \
    PINGER_PUBLIC_HOST=0.0.0.0 \
    PINGER_PUBLIC_PORT=8378 \
    PINGER_DATA_DIR=/data \
    PINGER_CONFIG=/config/pinger.config.json

WORKDIR /app
# No install step: the pinger has no runtime dependencies and Node runs the TypeScript as it is.
COPY package.json ./
COPY src ./src

RUN mkdir -p /data /config && chown -R node:node /data /config
USER node
VOLUME /data
# 8377 is the private page. 8378 is the public status page, and only listens when the
# config has a "public" section.
EXPOSE 8377 8378

# /healthz is the one route without auth. It only says the process is up.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PINGER_PORT || 8377) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# The container binds 0.0.0.0, so `run` refuses to start without PINGER_PASSWORD.
# The flag only hides Node's notice that node:sqlite is experimental.
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "src/cli.ts"]
CMD ["run"]
