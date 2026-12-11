# SAP S/4HANA simulator (OData V2 APIs with EWM) with the simulator config UI. Build context is sims/ (the app needs
# core/, the built ui/, and the sap-ecc engine for its seed):
#   docker build -f apps/sap-s4hana/Dockerfile -t plant-sim/sap-s4hana:0.1.0 .
# The compose file does this for you.

# build on the runner's own platform: the output is plain JS (prebuilt native addons ship for every arch), and
# running npm and vite under QEMU for arm64 crashes with "Illegal instruction"
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /sims
COPY . .
RUN npm ci --no-audit --no-fund \
 && npm run build -w @plant-sim/sim-ui \
 && rm -rf apps/sap-s4hana/data && node apps/sap-s4hana/tools/make-seed.mjs \
 && npm prune --omit=dev --no-audit --no-fund

FROM node:22-alpine
# the release this image belongs to (the release workflow passes it); the page header shows it
ARG SIM_VERSION=
ENV SIM_VERSION=${SIM_VERSION}
ENV NODE_ENV=production \
    UI_PORT=8080 \
    PROTOCOL_PORT=8000 \
    STATE_FILE=/data/config.json
WORKDIR /sims
COPY --from=build /sims/package.json ./
COPY --from=build /sims/node_modules ./node_modules
COPY --from=build /sims/core ./core
COPY --from=build /sims/ui/dist ./ui/dist
COPY --from=build /sims/apps/sap-s4hana/package.json ./apps/sap-s4hana/
COPY --from=build /sims/apps/sap-s4hana/src ./apps/sap-s4hana/src
COPY --from=build /sims/apps/sap-s4hana/service ./apps/sap-s4hana/service
COPY --from=build /sims/apps/sap-s4hana/presets ./apps/sap-s4hana/presets
COPY --from=build /sims/apps/sap-s4hana/data ./apps/sap-s4hana/data
COPY --from=build /sims/apps/sap-s4hana/NOTICE ./apps/sap-s4hana/NOTICE
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
# 8080 = config UI + control API; 8000 = the ICM HTTP port of instance 00, where SAP Gateway serves /sap/opu/odata
EXPOSE 8080 8000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:8000/health >/dev/null || exit 1
CMD ["node", "apps/sap-s4hana/src/main.mjs"]
