# One image per app. Build context is sims/ (the app needs core/, the built ui/ and apps/enip-logix,
# whose EtherNet/IP server it imports):
#   docker build -f apps/enip-cheese/Dockerfile -t plant-sim/enip-cheese:0.1.0 .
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
    PROTOCOL_PORT=44818 \
    STATE_FILE=/data/config.json
WORKDIR /sims
COPY --from=build /sims/package.json ./
COPY --from=build /sims/node_modules ./node_modules
COPY --from=build /sims/core ./core
COPY --from=build /sims/ui/dist ./ui/dist
COPY --from=build /sims/apps/enip-logix ./apps/enip-logix
COPY --from=build /sims/apps/enip-cheese ./apps/enip-cheese
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
# 8080 = config UI + control API; 44818 = EtherNet/IP (TCP sessions, UDP ListIdentity)
EXPOSE 8080 44818/tcp 44818/udp
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
CMD ["node", "apps/enip-cheese/src/main.mjs"]
