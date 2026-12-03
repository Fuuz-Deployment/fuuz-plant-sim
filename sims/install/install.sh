#!/usr/bin/env bash
# Fuuz equipment simulator installer for macOS and Linux.
#
# Installs one simulator and its own Fuuz device gateway in Docker, then opens the simulator's
# "Connect to Fuuz" page in the browser. Safe to run again: it updates an installed simulator.
#
#   install.sh enip-logix                  install (or update) the ControlLogix simulator
#   install.sh enip-logix --uninstall      stop and remove it (keeps the gateway pairing unless --remove-data)
#   install.sh --list                      the simulators you can install
#
# One-liner (what the Fuuz Marketplace shows):
#   curl -fsSL https://github.com/csFuuz/fuuz-simulators/releases/latest/download/install.sh | bash -s -- enip-logix
#
# Docker: uses whatever Docker engine is already there (Docker Desktop, OrbStack, Colima, Rancher Desktop,
# Docker Engine). If there is none it installs Docker Desktop on macOS (asks first) and Docker Engine on
# Linux (the free, open-source engine; asks first, needs sudo).
set -euo pipefail

BASE_URL="${FUUZ_SIMS_BASE_URL:-https://github.com/csFuuz/fuuz-simulators/releases/latest/download}"
ROOT="${FUUZ_SIMS_HOME:-$HOME/.fuuz-sims}"
SIM="" UNINSTALL=0 REMOVE_DATA=0 YES=0 NO_BROWSER=0 COMPOSE_FILE=""

# ── the simulators: id|title|ui port|host ports ───────────────────────────────────────────────
SIMS="enip-logix|Allen-Bradley ControlLogix (EtherNet/IP)|7031|7031 7032 44818 44819 5931
bms-building|Building management system (Modbus TCP + OPC UA)|7111|7111 5611 4911 5911"

say()  { printf '%s\n' "$*"; }
step() { printf '\n\033[36m==> %s\033[0m\n' "$*"; }
ok()   { printf '    \033[32m[ok]\033[0m %s\n' "$*"; }
warn() { printf '    \033[33m[!]\033[0m  %s\n' "$*"; }
fail() { printf '\n    \033[31m[x]\033[0m  %s\n' "$*"; exit 1; }
ask()  {  # ask "question" -> 0 for yes (default yes)
  [ "$YES" = 1 ] && return 0
  local a; read -r -p "    $1 [Y/n] " a </dev/tty || a=""
  case "$(printf %s "$a" | tr "[:upper:]" "[:lower:]")" in ""|y*) return 0;; *) return 1;; esac
}

while [ $# -gt 0 ]; do
  case "$1" in
    --list) printf '%s\n' "$SIMS" | while IFS='|' read -r id title _ _; do printf '  %-14s %s\n' "$id" "$title"; done; exit 0;;
    --uninstall) UNINSTALL=1;;
    --remove-data) REMOVE_DATA=1;;
    --yes|-y) YES=1;;
    --no-browser) NO_BROWSER=1;;
    --compose-file) COMPOSE_FILE="$2"; shift;;
    --base-url) BASE_URL="$2"; shift;;
    -*) fail "unknown option $1";;
    *) SIM="$1";;
  esac
  shift
done
[ -n "$SIM" ] || { say "Which simulator? install.sh <name>. --list shows them."; exit 2; }
LINE="$(printf '%s\n' "$SIMS" | grep "^$SIM|" || true)"
[ -n "$LINE" ] || { say "Unknown simulator '$SIM'. --list shows them."; exit 2; }
IFS='|' read -r _ TITLE UI PORTS <<<"$LINE"
DIR="$ROOT/$SIM"
PROJECT="fuuz-sim-$SIM"
URL="http://localhost:$UI/#connect"
OS="$(uname -s)"
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"
DOCKER="docker"   # becomes "sudo docker" on Linux until the user's docker group membership takes effect

printf '\n  Fuuz equipment simulator: %s\n  ------------------------------------------------------------\n' "$TITLE"

engine_up() { $DOCKER version --format '{{.Server.Version}}' >/dev/null 2>&1; }
wait_engine() {
  local n=0; printf '    waiting for Docker to start'
  while [ $n -lt "${1:-150}" ]; do engine_up && { printf '\n'; return 0; }; printf '.'; sleep 2; n=$((n + 1)); done
  printf '\n'; return 1
}
compose() { $DOCKER compose -p "$PROJECT" -f "$DIR/docker-compose.yml" "$@"; }

# ── uninstall ──────────────────────────────────────────────────────────────────────────────────
if [ "$UNINSTALL" = 1 ]; then
  step "Removing $TITLE"
  if command -v docker >/dev/null && { engine_up || { [ "$OS" = Linux ] && DOCKER="sudo docker" && engine_up; }; }; then
    [ -f "$DIR/docker-compose.yml" ] && compose down --remove-orphans
    # by the compose project label too, so this works when the install folder is already gone (an earlier uninstall)
    LEFT="$($DOCKER ps -aq --filter "label=com.docker.compose.project=$PROJECT")"
    [ -n "$LEFT" ] && $DOCKER rm -f $LEFT >/dev/null
    ok 'containers removed'
    if [ "$REMOVE_DATA" = 1 ]; then
      VOLS="$($DOCKER volume ls -q --filter "label=com.docker.compose.project=$PROJECT")"
      [ -n "$VOLS" ] && $DOCKER volume rm $VOLS >/dev/null
      ok 'gateway pairing and simulator settings deleted'
    else say '    The gateway pairing and simulator settings are kept (Docker volumes). --remove-data deletes them.'; fi
  else warn 'Docker is not running: nothing to stop'; fi
  rm -rf "$DIR"; ok 'removed'; exit 0
fi

# ── 1. this computer ───────────────────────────────────────────────────────────────────────────
step 'Checking this computer'
ARCH="$(uname -m)"
case "$OS" in
  Darwin) ok "macOS $(sw_vers -productVersion) ($ARCH)"; MEM_GB=$(( $(sysctl -n hw.memsize) / 1073741824 ));;
  Linux)  ok "$( (. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME") || echo Linux) ($ARCH)"; MEM_GB=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo) / 1048576 ));;
  *) fail "This installer is for macOS and Linux. On Windows use install.ps1.";;
esac
[ "$MEM_GB" -lt 8 ] && warn "$MEM_GB GB of memory: 8 GB or more is recommended for Docker." || ok "$MEM_GB GB memory"
FREE_GB=$(df -Pk "$HOME" | awk 'NR==2 {print int($4/1048576)}')
[ "$FREE_GB" -lt 10 ] && fail "Only $FREE_GB GB free. At least 10 GB is needed for Docker and the simulator."
ok "$FREE_GB GB free"

# ── 2. docker ──────────────────────────────────────────────────────────────────────────────────
step 'Checking Docker'
if command -v docker >/dev/null 2>&1 && engine_up; then
  ok "Docker engine $($DOCKER version --format '{{.Server.Version}}')"
elif [ "$OS" = Linux ] && command -v docker >/dev/null 2>&1 && sudo -n true 2>/dev/null && DOCKER="sudo docker" && engine_up; then
  ok "Docker engine $($DOCKER version --format '{{.Server.Version}}') (using sudo: log out and in to use docker without it)"
elif [ "$OS" = Darwin ]; then
  if [ -d /Applications/Docker.app ] || command -v docker >/dev/null 2>&1; then
    say '    Docker is installed but not running. Starting Docker Desktop...'
    open -a Docker 2>/dev/null || fail 'Start your Docker engine (Docker Desktop, OrbStack, Colima...) and run this installer again.'
    wait_engine 150 || fail 'Docker did not start. Open Docker Desktop, wait for "Engine running", and run this installer again.'
  else
    say '    Docker is not installed. The simulator runs in Docker, so this installer can install Docker Desktop for you.'
    say ''
    say '    Docker Desktop is free for personal use, education, open-source projects and small businesses'
    say '    (fewer than 250 employees AND less than USD 10 million annual revenue). Larger organizations need a'
    say '    paid Docker subscription: https://www.docker.com/pricing/  Terms: https://docs.docker.com/subscription/desktop-license/'
    say ''
    ask 'Install Docker Desktop and accept its license terms?' || fail 'Docker is required. Install Docker Desktop (or OrbStack / Colima) and run this installer again.'
    case "$ARCH" in arm64) DMG_ARCH=arm64;; *) DMG_ARCH=amd64;; esac
    DMG="$(mktemp -d)/Docker.dmg"
    say '    Downloading Docker Desktop (about 700 MB)...'
    curl -fL --progress-bar -o "$DMG" "https://desktop.docker.com/mac/main/$DMG_ARCH/Docker.dmg"
    say '    Installing Docker Desktop (your Mac password is asked for)...'
    sudo hdiutil attach -quiet -nobrowse -mountpoint /Volumes/FuuzDocker "$DMG"
    sudo /Volumes/FuuzDocker/Docker.app/Contents/MacOS/install --accept-license --user="$(id -un)"
    sudo hdiutil detach -quiet /Volumes/FuuzDocker || true
    rm -f "$DMG"
    ok 'Docker Desktop installed'
    open -a Docker
    wait_engine 210 || fail 'Docker Desktop was installed but has not started yet. Open it, wait for "Engine running", and run this installer again.'
  fi
  ok 'Docker running'
else  # Linux, no engine
  if command -v docker >/dev/null 2>&1; then
    say '    Docker is installed but not running. Starting it...'
    $SUDO systemctl start docker 2>/dev/null || true
    DOCKER="$SUDO docker"
    wait_engine 30 || fail 'The Docker engine did not start: sudo systemctl status docker'
  else
    say '    Docker is not installed. This installer can install Docker Engine (free and open source) with'
    say "    Docker's official script (https://get.docker.com). It needs sudo."
    ask 'Install Docker Engine?' || fail 'Docker is required. Install Docker Engine and run this installer again.'
    curl -fsSL https://get.docker.com | $SUDO sh
    $SUDO systemctl enable --now docker 2>/dev/null || true
    [ -n "$SUDO" ] && $SUDO usermod -aG docker "$(id -un)" && warn 'You were added to the docker group: log out and in to use docker without sudo.'
    DOCKER="$SUDO docker"
    wait_engine 30 || fail 'The Docker engine did not start: sudo systemctl status docker'
  fi
  ok 'Docker running'
fi
$DOCKER compose version >/dev/null 2>&1 || fail 'Docker Compose v2 ("docker compose") is missing. Install the docker-compose-plugin package and run this installer again.'

# ── 3. ports ───────────────────────────────────────────────────────────────────────────────────
step 'Checking ports'
if [ -z "$($DOCKER ps -q --filter "label=com.docker.compose.project=$PROJECT")" ]; then
  BUSY=""
  for p in $PORTS; do
    if command -v ss >/dev/null 2>&1; then ss -ltn "sport = :$p" | grep -q LISTEN && BUSY="$BUSY $p"   # Linux
    elif command -v lsof >/dev/null 2>&1; then lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1 && BUSY="$BUSY $p"; fi   # macOS
  done
  [ -n "$BUSY" ] && fail "Port(s)$BUSY are already in use. Stop whatever uses them (another simulator or gateway?) and run this installer again."
fi
ok "free: $PORTS"

# ── 4. files ───────────────────────────────────────────────────────────────────────────────────
step 'Getting the simulator'
mkdir -p "$DIR"
if [ -n "$COMPOSE_FILE" ]; then cp "$COMPOSE_FILE" "$DIR/docker-compose.yml"
else curl -fsSL -o "$DIR/docker-compose.yml" "$BASE_URL/$SIM.compose.yml" || fail "Could not download $BASE_URL/$SIM.compose.yml. Check the internet connection and try again."; fi
ok "$DIR/docker-compose.yml"
if ! $DOCKER network inspect plant-floor >/dev/null 2>&1; then
  $DOCKER network create --subnet 172.30.0.0/24 plant-floor >/dev/null || fail 'Could not create the Docker network plant-floor (172.30.0.0/24). Another network may use that range: docker network ls'
  ok 'network plant-floor created'
else ok 'network plant-floor'; fi

# ── 5. start ───────────────────────────────────────────────────────────────────────────────────
step 'Starting the simulator and its gateway (the first time downloads about 1 GB)'
compose up -d --remove-orphans || fail "docker compose up failed. See: docker compose -p $PROJECT logs"
printf '    waiting for the simulator'
n=0; until curl -fsS -m 3 "http://localhost:$UI/api/health" >/dev/null 2>&1; do
  n=$((n + 1)); [ $n -ge 60 ] && { printf '\n'; fail "The simulator did not answer on port $UI. See: docker compose -p $PROJECT logs"; }
  printf '.'; sleep 2
done
printf '\n'; ok 'simulator running'

printf '\n  \033[32mInstalled. Next: connect it to Fuuz. Your browser opens the steps at\n  %s\033[0m\n\n' "$URL"
say "  Stop it:    docker compose -p $PROJECT stop"
say "  Remove it:  run this installer again with --uninstall"
if [ "$NO_BROWSER" = 0 ]; then
  if [ "$OS" = Darwin ]; then open "$URL"; elif command -v xdg-open >/dev/null; then xdg-open "$URL" >/dev/null 2>&1 || true; fi
fi
