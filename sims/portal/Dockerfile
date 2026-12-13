# The launch panel for installed simulators (panel.mjs): the page, a proxy to each simulator's UI and live feed, and
# install / remove / update through the Docker engine's socket (docker CLI and compose in the image).
#   docker build -f portal/Dockerfile -t plant-sim/panel:0.1.0 .      (from sims/)
# No npm dependencies: Node built-ins only.
FROM node:22-alpine
RUN apk add --no-cache docker-cli docker-cli-compose
WORKDIR /app
COPY portal/manager.mjs portal/market.mjs portal/panel.mjs portal/policy.mjs ./
COPY portal/site ./site
ENV NODE_ENV=production PANEL_PORT=7990 PANEL_DATA=/data
RUN mkdir -p /data
EXPOSE 7990
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s CMD wget -qO- http://127.0.0.1:7990/health >/dev/null || exit 1
CMD ["node", "panel.mjs"]
