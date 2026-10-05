#!/usr/bin/env bash
# qdb-local.sh — a private, native QuestDB 10.0.1 for tests (no docker in the build container).
#
#   tools/qdb-local.sh start <name> <httpPort>    # pg = httpPort+1, ilp-tcp = httpPort+2, health = httpPort+3
#   tools/qdb-local.sh stop  <name>
#   tools/qdb-local.sh url   <name>                # prints http://localhost:<httpPort>
#
# Each agent/test suite uses its OWN <name> + ports so suites that drop tables cannot collide.
# The process tag is "<name>-qdb", so stopping "agentF" never matches "agentF-test" (questdb.sh greps by prefix).
# Data lives in $QDB_LOCAL_ROOT/<name> (default /home/claude/work/qdb-instances).
# Runtime: $QDB_HOME (default /home/claude/work/questdb-10.0.1, the -rt-linux-x86-64 tarball).
set -euo pipefail
cmd=${1:-}; name=${2:-}; port=${3:-}
QDB_HOME=${QDB_HOME:-/home/claude/work/questdb-10.0.1}
ROOT=${QDB_LOCAL_ROOT:-/home/claude/work/qdb-instances}
dir="$ROOT/$name"
[ -n "$name" ] || { echo "usage: $0 start|stop|url <name> [httpPort]" >&2; exit 2; }

case "$cmd" in
  start)
    [ -n "$port" ] || { echo "start needs <httpPort>" >&2; exit 2; }
    mkdir -p "$dir/conf"
    cat > "$dir/conf/server.conf" <<EOF
http.bind.to=0.0.0.0:$port
pg.net.bind.to=0.0.0.0:$((port + 1))
line.tcp.net.bind.to=0.0.0.0:$((port + 2))
http.min.net.bind.to=0.0.0.0:$((port + 3))
telemetry.enabled=false
metrics.enabled=true
EOF
    echo "$port" > "$dir/.port"
    "$QDB_HOME/bin/questdb.sh" start -d "$dir" -t "$name-qdb" >/dev/null
    for _ in $(seq 1 40); do
      if curl -sf "http://localhost:$port/exec?query=select%201" >/dev/null; then echo "http://localhost:$port"; exit 0; fi
      sleep 0.5
    done
    echo "QuestDB $name did not come up on $port" >&2; exit 1 ;;
  stop)
    "$QDB_HOME/bin/questdb.sh" stop -d "$dir" -t "$name-qdb" >/dev/null 2>&1 || true ;;
  url)
    echo "http://localhost:$(cat "$dir/.port")" ;;
  *) echo "usage: $0 start|stop|url <name> [httpPort]" >&2; exit 2 ;;
esac
