# SAP S/4HANA simulator (OData V2 APIs with EWM). Build context is sims/ (the seed comes from the sap-ecc simulator's):
#   docker build -f apps/sap-s4hana/Dockerfile -t plant-sim/sap-s4hana:0.1.0 .
# The compose file does this for you.

FROM node:22-alpine AS build
WORKDIR /sims
# the ECC engine (seed + BAPIs) makes the plant 1000 data; it has no npm dependencies of its own
COPY apps/sap-ecc/src ./apps/sap-ecc/src
COPY apps/sap-s4hana ./apps/sap-s4hana
RUN rm -rf apps/sap-s4hana/node_modules apps/sap-s4hana/data && node apps/sap-s4hana/tools/make-seed.mjs

FROM node:22-alpine
ENV NODE_ENV=production PORT=8000
WORKDIR /app
# no runtime npm dependencies
COPY --from=build /sims/apps/sap-s4hana/package.json ./
COPY --from=build /sims/apps/sap-s4hana/src ./src
COPY --from=build /sims/apps/sap-s4hana/service ./service
COPY --from=build /sims/apps/sap-s4hana/data ./data
COPY --from=build /sims/apps/sap-s4hana/NOTICE ./NOTICE
USER node
# 8000 = the ICM HTTP port of instance 00, where SAP Gateway serves /sap/opu/odata
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:8000/health >/dev/null || exit 1
CMD ["node", "src/server.mjs"]
