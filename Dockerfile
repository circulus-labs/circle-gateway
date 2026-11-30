# circle-gateway image (single-user mode for now).
#   client entry :8080 (publish this one), agent entry :8081 (internal network only)

ARG NODE_VERSION=24
ARG PNPM_VERSION=10.28.0

# ---- build ---------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS build
ARG PNPM_VERSION
RUN npm install -g "pnpm@${PNPM_VERSION}" && npm cache clean --force
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY protocol/package.json protocol/
COPY e2e/package.json e2e/
COPY gateway/package.json gateway/
RUN pnpm install --frozen-lockfile
COPY protocol protocol
COPY e2e e2e
COPY gateway gateway
RUN pnpm -r build \
 && pnpm --filter @circle/gateway deploy --prod --legacy /out/gateway

# ---- runtime -------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim
ENV TZ=Asia/Singapore \
    NODE_ENV=production \
    NODE_NO_WARNINGS=1 \
    GATEWAY_DATA_DIR=/data \
    GATEWAY_CLIENT_HOST=0.0.0.0 \
    GATEWAY_CLIENT_PORT=8080 \
    GATEWAY_AGENT_HOST=0.0.0.0 \
    GATEWAY_AGENT_PORT=8081
COPY --from=build --chown=node:node /out/gateway /opt/circle-gateway
# /run/circle-agent is where the self-hosted stack shares the generated agent credential.
RUN mkdir -p /data /run/circle-agent && chown node:node /data /run/circle-agent \
 && printf '#!/bin/sh\nexec node /opt/circle-gateway/dist/bin.js "$@"\n' > /usr/local/bin/circle-gateway \
 && chmod 755 /usr/local/bin/circle-gateway
USER node
VOLUME ["/data"]
EXPOSE 8080 8081
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.GATEWAY_CLIENT_PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["circle-gateway"]
