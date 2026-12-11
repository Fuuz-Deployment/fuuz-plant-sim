# Plant historian feeder (backfill + live append into QuestDB). Build context is sims/:
#   docker build -f apps/historian/Dockerfile -t plant-sim/historian-feeder:0.1.0 .
# The compose file does this for you; the historian itself is the stock questdb/questdb image.

FROM node:22-alpine
# the release this image belongs to (the release workflow passes it); the page header shows it
ARG SIM_VERSION=
ENV SIM_VERSION=${SIM_VERSION}
ENV NODE_ENV=production STATUS_PORT=8080
WORKDIR /app
# no runtime npm dependencies; the tag catalog is pre-built from the simulators' presets (tools/make-catalog.mjs)
COPY apps/historian/package.json ./
COPY apps/historian/src ./src
COPY apps/historian/catalog ./catalog
COPY apps/historian/NOTICE ./NOTICE
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=40 CMD wget -qO- http://127.0.0.1:8080/health >/dev/null || exit 1
CMD ["node", "src/feeder.mjs"]
