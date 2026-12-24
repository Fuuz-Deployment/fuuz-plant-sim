#!/bin/sh
# Adds the EtherNet/IP PLCs' other addresses next to the one compose gives this container (each PLC listens on port 44818
# of its own address), then starts Kōjō. Needs NET_ADMIN (kojo.compose.yml).
set -e
dev=$(ip -o -4 addr show | awk '$4 ~ /^198\.18\.0\./ { print $2; exit }')
if [ -n "$dev" ]; then
  for ip in ${PLC_ADDRESSES:-198.18.0.31 198.18.0.32 198.18.0.92}; do
    ip -o -4 addr show dev "$dev" | grep -q " $ip/" || ip addr add "$ip/24" dev "$dev"
  done
fi
exec fuuz-sim serve --no-open --no-shortcuts
