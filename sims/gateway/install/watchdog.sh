#!/bin/sh
# The sims gateway watchdog: the gateway container's healthcheck. It reads the gateway's own driver logs, finds a driver
# that has stopped for good, and restarts the gateway (the only cure: every driver runs in the one gateway process).
#
# The copy that runs is embedded in docker-compose.yml (the init service writes it into the gateway's data volume, and
# the gateway's healthcheck runs it every 30 s). Edit this file, then run `node gateway/install/embed-watchdog.mjs`
# from sims/; a test fails while the two differ.
#
# Two stalls are known (Fuuz device gateway 2026.12, drivers 2026.12.0.0507xxxx):
#   modbus   the Modbus TCP driver logs "Modbus client is disconnected" on every scan after its server went away and
#            came back, and never reconnects
#   socket   after "TCP Socket closed, attempting reconnect." the TCP socket driver may reconnect the socket (silently: the
#            device keeps answering) but never publishes again until the gateway restarts, and logs no new
#            "Initialized device". A driver still retrying a target that is down logs a new "closed" line each time,
#            so the clock runs from the last one
# Either one, unbroken for SIMS_WATCHDOG_STALL_SEC (default 300 s), restarts the gateway: SIGTERM to dumb-init (PID 1),
# which stops the gateway; the container exits and Docker's restart policy starts it again, pairing kept (as
# `docker restart`). A gateway that ignores SIGTERM for 90 s gets SIGKILL.
#
# Restarts back off, so a simulator that is really gone (stopped, or the device points at nothing) cannot make the
# gateway restart over and over: the 2nd restart within 6 h waits 30 min after the 1st, the 3rd 60 min, the 4th 2 h,
# then 4 h, at most. Every restart is written to sims-watchdog.log in the gateway's data folder (kept across restarts).
#
# Exit 0: healthy. Exit 1: a driver is stuck (Docker shows the gateway "unhealthy"); the output says which and what
# happens next. SIMS_WATCHDOG=off turns it off (always healthy), SIMS_WATCHDOG=report reports but never restarts.
# Only POSIX sh, grep, tail, sed, date and stat: the gateway image has no curl, ps or node.

MODE=${SIMS_WATCHDOG:-on}
DATA=${SIMS_WATCHDOG_DATA:-/root/.fuuzdevicegateway}
: > "$DATA/.sims-gateway-beat"                             # the gateway runs: its console waits for this (server.mjs)
[ "$MODE" = off ] || [ "$MODE" = 0 ] && { echo "watchdog off"; exit 0; }
LOGS=${SIMS_WATCHDOG_LOGS:-$DATA/logs}
HIST=${SIMS_WATCHDOG_HISTORY:-$DATA/sims-watchdog.log}
STATE=${SIMS_WATCHDOG_STATE:-/run/sims-watchdog}           # a tmpfs (docker-compose.yml): empty again when the container restarts,
                                                           # so a new gateway is not judged by the SIGTERM of the one before
STALL=${SIMS_WATCHDOG_STALL_SEC:-300}
GAP=${SIMS_WATCHDOG_GAP_SEC:-1800}
KILL=${SIMS_WATCHDOG_KILL:-kill}                           # tests swap this for a stub
NOW=${SIMS_WATCHDOG_NOW:-$(date +%s)}
FRESH=900                                                  # a device whose log has not moved for 15 min is gone: skip it
mkdir -p "$STATE" 2>/dev/null

ts() { [ -n "$1" ] && date -d "$1" +%s 2>/dev/null || echo 0; }    # ISO time of a log line -> epoch (GNU date); none: 0
newest() { ls -t "$1" 2>/dev/null | grep -a '^log-' | head -n 1; }
mtime() { stat -c %Y "$1" 2>/dev/null || echo 0; }
key() { echo "$1" | sed 's/[^A-Za-z0-9_.-]/_/g'; }
# the time of the last log header line (`[ 2026-12-08T08:02:35.375Z ] [info] (device) : text`) matching $2
last_at() { grep -a -- "$2" "$1" | tail -n 1 | sed -n 's/^\[ \([0-9T:.Z-]*\) \].*/\1/p'; }

stuck=""
# ── Modbus TCP: the newest scan error says "client is disconnected", and has said so for STALL seconds ──
for dir in "$LOGS"/modbusTCP/*/; do
  [ -d "$dir" ] || continue
  dev=$(basename "$dir"); f="$dir$(newest "$dir")"; k="$STATE/modbus.$(key "$dev")"
  [ -f "$f" ] && [ $((NOW - $(mtime "$f"))) -lt "$FRESH" ] || { rm -f "$k"; continue; }
  # the last 64 KB is a few seconds of a flood (each error is a header line and a JSON block): the message of the last
  # scan error, and its time, unless "Initialized device" (a restart, a reconnect) came after it
  last=$(tail -c 65536 "$f" | awk '
    /^\[ / { hdr = $0; if (hdr ~ / : Initialized device /) { at = ""; msg = "" }; next }
    /"message":/ { if (hdr ~ /Failed to scan Modbus/) { at = hdr; msg = $0 } }
    END { if (msg ~ /Modbus client is disconnected/) { sub(/^\[ /, "", at); sub(/ \].*/, "", at); print at } }')
  at=$(ts "$last")
  if [ "$at" -gt 0 ] && [ $((NOW - at)) -le 120 ]; then
    [ -f "$k" ] || echo "$NOW" > "$k"
    since=$(cat "$k"); age=$((NOW - since))
    [ "$age" -ge "$STALL" ] && stuck="$stuck modbus:$dev(${age}s)"
    [ "$age" -lt "$STALL" ] && echo "modbusTCP/$dev: disconnected for ${age}s (restart at ${STALL}s)"
  else rm -f "$k"; fi
done

# ── TCP socket: the last "TCP Socket closed" is newer than the last "Initialized device", for STALL seconds ──
for dir in "$LOGS"/tcpSocket/*/; do
  [ -d "$dir" ] || continue
  dev=$(basename "$dir"); f="$dir$(newest "$dir")"; k="$STATE/socket.$(key "$dev")"
  [ -f "$f" ] && [ $((NOW - $(mtime "$f"))) -lt "$FRESH" ] || { rm -f "$k"; continue; }
  closed=$(ts "$(last_at "$f" 'TCP Socket closed')")
  init=$(ts "$(last_at "$f" ' : Initialized device ')")
  if [ "$closed" -gt 0 ] && [ "$closed" -ge "$init" ]; then
    echo "$closed" > "$k"
  elif [ "$init" -gt 0 ]; then
    rm -f "$k"
  fi                                    # neither in today's file (a new day): keep what was seen before
  [ -f "$k" ] || continue
  since=$(cat "$k"); age=$((NOW - since))
  [ "$age" -ge "$STALL" ] && stuck="$stuck socket:$dev(${age}s)"
  [ "$age" -lt "$STALL" ] && echo "tcpSocket/$dev: socket closed ${age}s ago, no reconnect yet (restart at ${STALL}s)"
done

[ -z "$stuck" ] && { rm -f "$STATE/term"; echo "healthy"; exit 0; }
echo "stuck:$stuck"
[ "$MODE" = report ] && { echo "SIMS_WATCHDOG=report: not restarting"; exit 1; }

# ── already stopping: SIGKILL the gateway if it ignored SIGTERM for 90 s ──
if [ -f "$STATE/term" ]; then
  t=$(cat "$STATE/term")
  if [ $((NOW - t)) -ge 90 ]; then
    child=$(cat /proc/1/task/1/children 2>/dev/null | cut -d' ' -f1)
    [ -n "$child" ] && $KILL -KILL "$child" && echo "the gateway ignored SIGTERM: SIGKILL sent"
  else echo "restart in progress"; fi
  exit 1
fi

# ── back off: restarts in the last 6 h decide how long after the last one the next may come ──
recent=0; last=0
if [ -f "$HIST" ]; then
  for e in $(grep -a ' restart ' "$HIST" | cut -d' ' -f1); do
    [ $((NOW - e)) -lt 21600 ] && recent=$((recent + 1)) && last=$e
  done
fi
wait=0
if [ "$recent" -gt 0 ]; then
  wait=$GAP; i=1
  while [ "$i" -lt "$recent" ] && [ "$wait" -lt 14400 ]; do wait=$((wait * 2)); i=$((i + 1)); done
  [ "$wait" -gt 14400 ] && wait=14400
fi
if [ $((NOW - last)) -lt "$wait" ]; then
  echo "not restarting yet: $recent restart(s) in 6 h, the next may come $((wait - NOW + last))s from now"
  exit 1
fi

echo "$NOW restart $(date -u -d "@$NOW" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)$stuck" >> "$HIST"
tail -n 200 "$HIST" > "$HIST.tmp" 2>/dev/null && mv "$HIST.tmp" "$HIST"
echo "$NOW" > "$STATE/term"
$KILL -TERM 1 && echo "restarting the gateway (SIGTERM to PID 1)"
exit 1
