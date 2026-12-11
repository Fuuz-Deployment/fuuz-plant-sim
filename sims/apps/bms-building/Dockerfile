# One image per app. Build context is sims/ (the app needs core/ and the built ui/):
#   docker build -f apps/bms-building/Dockerfile -t plant-sim/bms-building:0.1.0 .
# The compose file does this for you.

# build on the runner's own platform: the output is plain JS (prebuilt native addons ship for every arch), and
# running npm and vite under QEMU for arm64 crashes with "Illegal instruction"
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /sims
COPY . .
RUN npm ci --no-audit --no-fund \
 && npm run build -w @plant-sim/sim-ui \
 && npm prune --omit=dev --no-audit --no-fund

FROM node:22-alpine
# the release this image belongs to (the release workflow passes it); the page header shows it
ARG SIM_VERSION=
ENV SIM_VERSION=${SIM_VERSION}
ENV NODE_ENV=production \
    UI_PORT=8080 \
    PROTOCOL_PORT=502 \
    OPCUA_PORT=4840 \
    OPCUA_PATH=/UA/BMS \
    STATE_FILE=/data/config.json
WORKDIR /sims
COPY --from=build /sims/package.json ./
COPY --from=build /sims/node_modules ./node_modules
COPY --from=build /sims/core ./core
COPY --from=build /sims/ui/dist ./ui/dist
COPY --from=build /sims/apps/bms-building ./apps/bms-building
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
# 8080 = config UI + control API; 502 = Modbus TCP (non-root bind: compose sets net.ipv4.ip_unprivileged_port_start=0);
# 4840 = OPC UA (opc.tcp://<host>:4840/UA/BMS). The OPC UA certificate store is /data/pki (created on first start).
EXPOSE 8080 502 4840
HEALTHCHECK --interval=15s --timeout=3s --start-period=15s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
CMD ["node", "apps/bms-building/src/main.mjs"]
