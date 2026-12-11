# MQTT auto plant (publisher + config UI). Build context is sims/:
#   docker build -f apps/mqtt-auto-plant/Dockerfile -t plant-sim/mqtt-auto-plant:0.1.0 .
# The broker is a separate service (eclipse-mosquitto) in docker-compose.yml. The Sparkplug / UNS
# layer is imported from apps/mqtt-factory, so its src and proto are copied too.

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
    BROKER_URL=mqtt://auto-broker:1883
WORKDIR /sims
COPY --from=build /sims/package.json ./
COPY --from=build /sims/node_modules ./node_modules
COPY --from=build /sims/core ./core
COPY --from=build /sims/ui/dist ./ui/dist
COPY --from=build /sims/apps/mqtt-factory/package.json ./apps/mqtt-factory/
COPY --from=build /sims/apps/mqtt-factory/src ./apps/mqtt-factory/src
COPY --from=build /sims/apps/mqtt-factory/proto ./apps/mqtt-factory/proto
COPY --from=build /sims/apps/mqtt-auto-plant/package.json ./apps/mqtt-auto-plant/
COPY --from=build /sims/apps/mqtt-auto-plant/src ./apps/mqtt-auto-plant/src
COPY --from=build /sims/apps/mqtt-auto-plant/presets ./apps/mqtt-auto-plant/presets
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
# 8080 = config UI + control API. The plant is an MQTT client: it listens on no protocol port.
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
CMD ["node", "apps/mqtt-auto-plant/src/main.mjs"]
