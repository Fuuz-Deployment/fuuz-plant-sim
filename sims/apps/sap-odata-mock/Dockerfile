# SAP Gateway OData mock (ZPP_PRODORD_SRV) on SAP's open-source fe-mockserver-core. Build context is sims/
# (the data comes from the sap-ecc simulator's seed):
#   docker build -f apps/sap-odata-mock/Dockerfile -t plant-sim/sap-odata-mock:0.1.0 .
# The compose file does this for you.

# build on the runner's own platform: the output is plain JS (prebuilt native addons ship for every arch), and
# running npm and vite under QEMU for arm64 crashes with "Illegal instruction"
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /sims
# the ECC engine (seed + BAPIs) makes the data; it has no npm dependencies of its own
COPY apps/sap-ecc/src ./apps/sap-ecc/src
COPY apps/sap-ecc/presets ./apps/sap-ecc/presets
COPY apps/sap-odata-mock/package.json apps/sap-odata-mock/package-lock.json ./apps/sap-odata-mock/
RUN cd apps/sap-odata-mock && npm ci --omit=dev --no-audit --no-fund --workspaces=false
COPY apps/sap-odata-mock ./apps/sap-odata-mock
RUN node apps/sap-odata-mock/tools/make-mockdata.mjs

FROM node:22-alpine
# the release this image belongs to (the release workflow passes it); the page header shows it
ARG SIM_VERSION=
ENV SIM_VERSION=${SIM_VERSION}
ENV NODE_ENV=production PORT=8000
WORKDIR /app
COPY --from=build /sims/apps/sap-odata-mock/package.json ./
COPY --from=build /sims/apps/sap-odata-mock/node_modules ./node_modules
COPY --from=build /sims/apps/sap-odata-mock/src ./src
COPY --from=build /sims/apps/sap-odata-mock/service ./service
COPY --from=build /sims/apps/sap-odata-mock/data ./data
COPY --from=build /sims/apps/sap-odata-mock/NOTICE ./NOTICE
USER node
# 8000 = the ICM HTTP port of instance 00, where SAP Gateway serves /sap/opu/odata
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:8000/health >/dev/null || exit 1
CMD ["node", "src/server.mjs"]
