# AMR fleet (VDA 5050 publisher + fleet manager REST + config UI). Build context is sims/:
#   docker build -f apps/mqtt-amr-fleet/Dockerfile -t plant-sim/mqtt-amr-fleet:0.1.0 .
# The broker is the shared mqtt-broker (apps/mqtt-factory/docker-compose.yml). The MQTT session class (Conn) is
# imported from apps/mqtt-factory, so its src is copied too.

# build on the runner's own platform: the output is plain JS (prebuilt native addons ship for every arch), and
# running npm and vite under QEMU for arm64 crashes with "Illegal instruction"
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /sims
COPY . .
RUN rm -rf apps/mqtt-factory/mosquitto/certs \
 && npm ci --no-audit --no-fund \
 && npm run build -w @plant-sim/sim-ui \
 && npm prune --omit=dev --no-audit --no-fund

FROM node:22-alpine
# the release this image belongs to (the release workflow passes it); the page header shows it
ARG SIM_VERSION=
ENV SIM_VERSION=${SIM_VERSION}
ENV NODE_ENV=production \
    UI_PORT=8080 \
    STATE_FILE=/data/config.json \
    BROKER_URL=mqtt://mqtt-broker:1883
WORKDIR /sims
COPY --from=build /sims/package.json ./
COPY --from=build /sims/node_modules ./node_modules
COPY --from=build /sims/core ./core
COPY --from=build /sims/ui/dist ./ui/dist
COPY --from=build /sims/apps/mqtt-factory/package.json ./apps/mqtt-factory/
COPY --from=build /sims/apps/mqtt-factory/src ./apps/mqtt-factory/src
COPY --from=build /sims/apps/mqtt-amr-fleet/package.json ./apps/mqtt-amr-fleet/
COPY --from=build /sims/apps/mqtt-amr-fleet/src ./apps/mqtt-amr-fleet/src
COPY --from=build /sims/apps/mqtt-amr-fleet/presets ./apps/mqtt-amr-fleet/presets
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
# 8080 = config UI + control API, 8090 = fleet manager REST API. The robots are MQTT clients: no protocol port.
EXPOSE 8080 8090
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
CMD ["node", "apps/mqtt-amr-fleet/src/main.mjs"]
