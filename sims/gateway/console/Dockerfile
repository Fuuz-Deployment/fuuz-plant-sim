# The sims gateway console: Fuuz connection (proxy) settings, WAN cut / restore and the store-and-forward queue.
# Runs with `network_mode: service:gateway` and `cap_add: [NET_ADMIN]` (see ../docker-compose.yml).
#   docker build -f gateway/console/Dockerfile -t plant-sim/gateway-console:0.1.0 .      (from sims/)
# No npm dependencies: Node built-ins + iptables / ip6tables.
# pinned, so a rebuild of a release is the same image; move it on deliberately, with the Node of the release workflow
FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400

# iptables (nft backend by default on Alpine; set IPTABLES=iptables-legacy / IP6TABLES=ip6tables-legacy to match
# a legacy host). curl is for checks from inside the gateway's namespace, where it can't be installed during a cut.
RUN apk add --no-cache iptables curl \
 && (command -v ip6tables >/dev/null || apk add --no-cache ip6tables)

WORKDIR /app
COPY gateway/console/package.json ./package.json
COPY gateway/console/src ./src

ENV PORT=4860
EXPOSE 4860
# root is required: iptables needs CAP_NET_ADMIN in the gateway's namespace (granted by compose)
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4860/health >/dev/null || exit 1
CMD ["node", "src/main.mjs"]
