# One machine per container: our Node app (core + config UI + CNC model + SHDR adapter + HTTP
# front / Haas-style agent) plus the official MTConnect C++ agent for the FANUC and Mori presets.
# Build context is sims/:
#   docker build -f apps/mtconnect-cnc/Dockerfile -t plant-sim/mtconnect-cnc:0.1.0 .

# build on the runner's own platform: the output is plain JS (prebuilt native addons ship for every arch), and
# running npm and vite under QEMU for arm64 crashes with "Illegal instruction"
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /sims
COPY . .
RUN npm ci --no-audit --no-fund \
 && npm run build -w @plant-sim/sim-ui \
 && npm prune --omit=dev --no-audit --no-fund

# cppagent 2.8.0.6 (Apache-2.0, github.com/mtconnect/cppagent): a musl binary that needs only
# libstdc++ and libgcc, both already in node:22-alpine. Copied with its schemas and styles.
FROM mtconnect/agent:2.8.0.6 AS cppagent

FROM node:22-alpine
# the release this image belongs to (the release workflow passes it); the page header shows it
ARG SIM_VERSION=
ENV SIM_VERSION=${SIM_VERSION}
ENV NODE_ENV=production \
    UI_PORT=8080 \
    STATE_FILE=/data/config.json \
    AGENT_DIR=/data/agent \
    MTCAGENT_BIN=/usr/bin/mtcagent \
    MTCAGENT_DATA=/mtconnect/data
COPY --from=cppagent /usr/bin/mtcagent /usr/bin/mtcagent
COPY --from=cppagent /mtconnect/data /mtconnect/data
WORKDIR /sims
COPY --from=build /sims/package.json ./
COPY --from=build /sims/node_modules ./node_modules
COPY --from=build /sims/core ./core
COPY --from=build /sims/ui/dist ./ui/dist
COPY --from=build /sims/apps/mtconnect-cnc ./apps/mtconnect-cnc
RUN mkdir -p /data/agent && chown -R node:node /data && /usr/bin/mtcagent version >/dev/null
USER node
VOLUME /data
# 8080 = config UI + control API; 5000 = agent (FANUC / Mori presets); 8082 = agent (Haas presets).
# The agent port is PROTOCOL_PORT (compose sets it per machine), else the preset's settings.port.
EXPOSE 8080 5000 8082
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
CMD ["node", "apps/mtconnect-cnc/src/main.mjs"]
