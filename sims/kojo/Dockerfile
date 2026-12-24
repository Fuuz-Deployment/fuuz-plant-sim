# Fuuz Kōjō in a container, for kojo.compose.yml (../install/kojo-compose.mjs): the release's own Linux executable, the
# same file users download. The simulators are not in the image: the app installs them into its data volume (/data).
#   docker build -f kojo/Dockerfile -t plant-sim/kojo:dev <a folder with kojo/ and fuuz-sim-linux-x64 or -arm64>
FROM debian:bookworm-slim
ARG TARGETARCH
# iproute2: the EtherNet/IP PLCs' own addresses (start.sh)
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates iproute2 && rm -rf /var/lib/apt/lists/*
COPY fuuz-sim-linux-* /tmp/
COPY kojo/start.sh /usr/local/bin/kojo-start
RUN case "$TARGETARCH" in amd64) a=x64 ;; arm64) a=arm64 ;; *) echo "no fuuz-sim for $TARGETARCH"; exit 1 ;; esac \
 && install -m 755 "/tmp/fuuz-sim-linux-$a" /usr/local/bin/fuuz-sim && rm /tmp/fuuz-sim-linux-* && chmod 755 /usr/local/bin/kojo-start
# FUUZ_SIM_DOCKER: listen on the container's address (compose publishes the ports on 127.0.0.1), and look for the gateway
# in the container next to this one (binary/src/local.mjs, setup.mjs)
ENV FUUZ_SIM_DOCKER=1 FUUZ_SIM_HOME=/data FUUZ_SIM_NO_SHORTCUTS=1
VOLUME /data
EXPOSE 4880
HEALTHCHECK --interval=15s --timeout=3s --start-period=60s --retries=4 CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/4880"]
CMD ["kojo-start"]
