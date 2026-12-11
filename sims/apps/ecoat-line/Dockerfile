# One image per app. Build context is sims/ (the app needs core/ and the built ui/):
#   docker build -f apps/ecoat-line/Dockerfile -t plant-sim/ecoat-line:0.1.0 .
# The compose file does this for you. No extra build context: the hoist planner from the MES app is
# vendored in src/engine/vendor/ (see README § Where the schedule comes from).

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
    PROTOCOL_PORT=4870 \
    OPCUA_PATH=/UA/PlantSim \
    STATE_FILE=/data/config.json
WORKDIR /sims
COPY --from=build /sims/package.json ./
COPY --from=build /sims/node_modules ./node_modules
COPY --from=build /sims/core ./core
COPY --from=build /sims/ui/dist ./ui/dist
COPY --from=build /sims/apps/ecoat-line ./apps/ecoat-line
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
# 8080 = config UI + control API; 4870 = OPC UA (opc.tcp://<host>:4870/UA/PlantSim, what the MES device ecoatSimOpcua uses).
# The OPC UA certificate store is /data/pki (created on first start).
EXPOSE 8080 4870
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
CMD ["node", "apps/ecoat-line/src/main.mjs"]
