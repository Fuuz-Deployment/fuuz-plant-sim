#!/usr/bin/env bash
# Fuuz equipment simulator installer for macOS and Linux.
#
# Installs simulators in Docker, all sharing one Fuuz device gateway (sims-gateway), then opens the
# simulator's "Connect to Fuuz" page in the browser. Safe to run again: it updates an installed simulator.
#
#   install.sh enip-logix                  install (or update) the ControlLogix simulator (and the gateway, the first time)
#   install.sh all                         install (or update) every simulator, one after the other (16 GB memory recommended)
#   install.sh opcua-mes,enip-logix        install (or update) several simulators
#   install.sh --bundle bootcamp-301       install (or update) a ready-made set of simulators (--list shows the bundles)
#   install.sh                             asks which simulators or bundle to install, from a list
#   install.sh enip-logix --reset          put the simulator back to its first-start settings (the gateway stays paired)
#   install.sh historian --wipe-data       delete the data a simulator's database holds (it starts again empty; settings kept)
#   install.sh enip-logix --uninstall      stop and remove it (keeps its settings unless --remove-data)
#   install.sh all --uninstall --remove-data --remove-images
#                                          remove every simulator and the gateway, their data and their images (start over)
#   install.sh gateway                     install (or repair) only the shared gateway
#   install.sh panel                       install (or repair) only the launch panel (http://localhost:7990): every
#                                          simulator of the release, live, with Install, Remove and Update buttons
#   install.sh --update-gateway            pull the latest Fuuz gateway (it never updates itself in Docker)
#   install.sh --status                    what is installed and running
#   install.sh --list                      the simulators you can install
#   install.sh --desktop-shortcuts         add desktop shortcuts to the launch panel, the gateway and its console (asked the first
#                                          time; --no-desktop-shortcuts removes them). Remembered
#   install.sh enip-logix --port 8080      the launch panel's port (default 7990, asked the first time): the one web port
#                                          every simulator's page is reachable on (http://localhost:<port>/probe/<UI port>/)
#   install.sh --remote-access             open the simulators, the gateway and the panel to other computers (a Fuuz
#                                          gateway or OPC UA client on another machine, an instructor's browser, Tailscale)
#   install.sh --local-only                back to this computer only (the default)
#   (--port, --remote-access and --local-only are remembered for later runs and the launch panel's installs; alone, the
#   last two re-apply every installed simulator)
#
# Network: everything publishes its ports on this computer's loopback (127.0.0.1) only. A Fuuz gateway installed here
# (the shared sims-gateway) reaches the simulators over the Docker network plant-floor at their usual addresses and
# ports, and browsers and tools on this computer use localhost. Other computers reach nothing until --remote-access.
#
# One-liner (what the Fuuz Marketplace shows):
#   curl -fsSL https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/install.sh | bash -s -- enip-logix
#
# Docker: uses whatever Docker engine is already there (Docker Desktop, OrbStack, Colima, Rancher Desktop,
# Docker Engine). If there is none it installs Docker Desktop on macOS (asks first) and Docker Engine on
# Linux (the free, open-source engine; asks first, needs sudo).
set -euo pipefail

BASE_URL="${FUUZ_SIMS_BASE_URL:-https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download}"
# the Fuuz Marketplace: its approved factory-sim-* listings are simulators released from their own repos (empty = off)
MARKET="${SIMS_MARKETPLACE-https://marketplace.fuuz.com}"
MARKET_OWNER="${SIMS_MARKET_OWNER:-Fuuz-Deployment}"
ROOT="${FUUZ_SIMS_HOME:-$HOME/.fuuz-sims}"
SIM="" BUNDLE="" ACCESS="" PORT_ARG="" SHORTCUTS_ARG="" NO_PANEL=0 PANEL_COMPOSE_FILE="" ACTION=install REMOVE_DATA=0 REMOVE_IMAGES=0 YES=0 NO_BROWSER=0 COMPOSE_FILE="" GATEWAY_COMPOSE_FILE="" BROKER_COMPOSE_FILE=""

# ── the simulators: id|title|ui port|host ports|needs|health|open[|release URL|compose sha256] ───────────────────
# Empty here and in the release: every simulator comes from the Fuuz Marketplace (market_sims, below), at the version
# Fuuz approved, from its own repo's release.
SIMS=""

# ── the shared gateway (gateway.compose.yml): the Fuuz device gateway, its console and its proxy ──
GATEWAY_PORT="${GATEWAY_PORT:-5990}"
CONSOLE_PORT="${CONSOLE_PORT:-4860}"
GW_PROJECT=fuuz-sims-gateway
GW_URL="http://localhost:$GATEWAY_PORT"
GW_CONSOLE="http://localhost:$CONSOLE_PORT/ui"
# the launch panel (panel.compose.yml): installed with the first simulator; installs, removes and updates them later
PANEL_PORT_FROM_ENV="${PANEL_PORT:-}"   # set in the environment: wins over the saved one
PANEL_PORT="${PANEL_PORT:-7990}"
PANEL_URL="http://localhost:$PANEL_PORT/#/launch"
BUNDLES=""

say()  { printf '%s\n' "$*"; }
step() { printf '\n\033[36m==> %s\033[0m\n' "$*"; }
ok()   { printf '    \033[32m[ok]\033[0m %s\n' "$*"; }
warn() { printf '    \033[33m[!]\033[0m  %s\n' "$*"; }
fail() { printf '\n    \033[31m[x]\033[0m  %s\n' "$*"; exit 1; }
ask()  {  # ask "question" [n] -> 0 for yes (default yes, or no with a second argument)
  if [ "$YES" = 1 ]; then [ -z "${2:-}" ]; return; fi
  local a; read -r -p "    $1 $([ -z "${2:-}" ] && echo '[Y/n]' || echo '[y/N]') " a </dev/tty || a=""
  case "$(printf %s "$a" | tr "[:upper:]" "[:lower:]")" in y*) return 0;; "") [ -z "${2:-}" ];; *) return 1;; esac
}

while [ $# -gt 0 ]; do
  case "$1" in
    --list) ACTION=list;;
    --bundle) BUNDLE="$2"; shift;;
    --no-panel) NO_PANEL=1;;
    --panel-compose-file) PANEL_COMPOSE_FILE="$2"; shift;;
    --uninstall) ACTION=uninstall;;
    --reset) ACTION=reset;;
    --wipe-data) ACTION=wipe-data;;
    --update-gateway) ACTION=update-gateway;;
    --status) ACTION=status;;
    --remove-data) REMOVE_DATA=1;;
    --remove-images) REMOVE_IMAGES=1;;
    --yes|-y) YES=1;;
    --no-browser) NO_BROWSER=1;;
    --compose-file) COMPOSE_FILE="$2"; shift;;
    --gateway-compose-file) GATEWAY_COMPOSE_FILE="$2"; shift;;
    --broker-compose-file) BROKER_COMPOSE_FILE="$2"; shift;;
    --base-url) BASE_URL="$2"; shift;;
    --port) PORT_ARG="${2:-}"; shift;;
    --remote-access) ACCESS=remote;;
    --local-only) ACCESS=local;;
    --desktop-shortcuts) SHORTCUTS_ARG=1;;
    --no-desktop-shortcuts) SHORTCUTS_ARG=0;;
    -*) fail "unknown option $1";;
    *) SIM="$1";;
  esac
  shift
done
# ── this computer's choices, kept between runs (settings.env): the panel's port and where ports are published ──────
SETTINGS="$ROOT/settings.env"
saved() { [ -f "$SETTINGS" ] && sed -n "s/^$1=\([0-9.]*\)\$/\1/p" "$SETTINGS" | tail -1; true; }
FIRST_RUN=1; [ -f "$SETTINGS" ] && FIRST_RUN=0
if [ -n "$PORT_ARG" ]; then PANEL_PORT="$PORT_ARG"; elif [ -z "$PANEL_PORT_FROM_ENV" ] && [ -n "$(saved PANEL_PORT)" ]; then PANEL_PORT="$(saved PANEL_PORT)"; fi
case "$ACCESS" in remote) SIMS_BIND=0.0.0.0;; local) SIMS_BIND=127.0.0.1;; *) SIMS_BIND="${SIMS_BIND:-$(saved SIMS_BIND)}"; SIMS_BIND="${SIMS_BIND:-127.0.0.1}";; esac
case "$PANEL_PORT" in ''|*[!0-9]*) fail "--port: a port number (1024-65535), not '$PANEL_PORT'";; esac
{ [ "$PANEL_PORT" -ge 1024 ] && [ "$PANEL_PORT" -le 65535 ]; } || fail "--port: a port number from 1024 to 65535, not $PANEL_PORT"
printf '%s' "$SIMS_BIND" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' || fail "SIMS_BIND must be an IPv4 address (127.0.0.1, or 0.0.0.0 for every interface), not '$SIMS_BIND'"
PANEL_URL="http://localhost:$PANEL_PORT/#/launch"
export SIMS_BIND PANEL_PORT
DESKTOP_SHORTCUTS="${SHORTCUTS_ARG:-$(saved DESKTOP_SHORTCUTS)}"   # 1 add, 0 none, empty: not asked yet
save_settings() { mkdir -p "$ROOT" && printf '# written by install.sh: --port, --remote-access / --local-only, --desktop-shortcuts\nPANEL_PORT=%s\nSIMS_BIND=%s\n%s' "$PANEL_PORT" "$SIMS_BIND" "${DESKTOP_SHORTCUTS:+DESKTOP_SHORTCUTS=$DESKTOP_SHORTCUTS
}" > "$SETTINGS"; }
# ── desktop shortcuts to the launch panel, the gateway and its console (asked once; --desktop-shortcuts / --no-desktop-shortcuts) ──
# macOS: .webloc files on the Desktop. Linux: .desktop launchers on the desktop and in the applications menu
# (~/.local/share/applications), marked trusted for GNOME. Both open the page in the default browser.
SC_PANEL='Factory Simulation Suite' SC_GATEWAY='Fuuz Gateway (sims-gateway)' SC_CONSOLE='Fuuz Gateway Console (sims-gateway)'
desktop_dir() { if [ "$OS" = Linux ] && command -v xdg-user-dir >/dev/null 2>&1; then xdg-user-dir DESKTOP; else printf '%s\n' "$HOME/Desktop"; fi; }
shortcut_files() {  # every file a shortcut named $1 may have, one per line
  local d; d="$(desktop_dir)"
  if [ "$OS" = Darwin ]; then printf '%s\n' "$d/$1.webloc"
  else printf '%s\n' "$d/fuuz-sims-$2.desktop" "${XDG_DATA_HOME:-$HOME/.local/share}/applications/fuuz-sims-$2.desktop"; fi
}
add_shortcut() {  # add_shortcut <name> <key> <url> <comment>
  local d f; d="$(desktop_dir)"
  if [ "$OS" = Darwin ]; then
    [ -d "$d" ] || return 0
    printf '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>URL</key>\n\t<string>%s</string>\n</dict>\n</plist>\n' "$3" > "$d/$1.webloc"
    return 0
  fi
  while IFS= read -r f; do
    [ -d "$(dirname "$f")" ] || { case "$f" in */applications/*) mkdir -p "$(dirname "$f")";; *) continue;; esac; }
    printf '[Desktop Entry]\nType=Application\nName=%s\nComment=%s\nExec=xdg-open "%s"\nIcon=web-browser\nTerminal=false\nCategories=Development;\n' "$1" "$4" "$3" > "$f"
    chmod +x "$f"
    command -v gio >/dev/null 2>&1 && gio set "$f" metadata::trusted true >/dev/null 2>&1 || true
  done < <(shortcut_files "$1" "$2")
}
remove_shortcut() {  # remove_shortcut <name> <key>
  local f
  while IFS= read -r f; do rm -f "$f"; done < <(shortcut_files "$1" "$2")
}
sync_shortcuts() {  # after an install: add (or, when turned off, remove) the three shortcuts
  case "$DESKTOP_SHORTCUTS" in
    1) [ -d "$ROOT/panel" ] && add_shortcut "$SC_PANEL" panel "$PANEL_URL" 'Fuuz simulators: install, start, stop and update them'
       [ -d "$ROOT/gateway" ] && add_shortcut "$SC_GATEWAY" gateway "$GW_URL" 'The Fuuz gateway the simulators share: pair it and see its devices'
       [ -d "$ROOT/gateway" ] && add_shortcut "$SC_CONSOLE" gateway-console "$GW_CONSOLE" 'The gateway console: its Fuuz connection, proxy and WAN cut'
       ok "desktop shortcuts: $SC_PANEL, $SC_GATEWAY, $SC_CONSOLE";;
    0) local had="" f
       while IFS= read -r f; do if [ -e "$f" ]; then had=1; fi; done < <(shortcut_files "$SC_PANEL" panel; shortcut_files "$SC_GATEWAY" gateway; shortcut_files "$SC_CONSOLE" gateway-console)
       remove_shortcut "$SC_PANEL" panel; remove_shortcut "$SC_GATEWAY" gateway; remove_shortcut "$SC_CONSOLE" gateway-console
       [ -n "$had" ] && ok 'Desktop shortcuts removed';;
  esac; true
}
access_note() { if [ "$SIMS_BIND" = 127.0.0.1 ]; then say '    Network: this computer only (127.0.0.1). --remote-access opens the simulators to other computers.'
  else warn "Network: remote access is on: the simulators, the gateway and the panel answer other computers on $SIMS_BIND (--local-only closes them)."
    warn 'Anyone who reaches this computer can then change the simulators. The panel answers other computers only with PANEL_ALLOWED_HOSTS and PANEL_TOKEN set.'; fi; }
sim_line() { printf '%s\n' "$SIMS" | grep "^$1|" || true; }
# a simulator to remove, check or reset that the lists don't name (the marketplace unreachable, or it was delisted):
# known by its install folder or its compose project, with its id for a title; with --compose-file, any id
local_sim() { printf '%s' "$1" | grep -Eq '^[a-z0-9]+(-[a-z0-9]+)*$' && case "$1" in gateway|panel|broker|all) false;; *) true;; esac \
  && { [ -d "$ROOT/$1" ] || [ -n "$(docker ps -aq --filter "label=com.docker.compose.project=fuuz-sim-$1" 2>/dev/null)" ]; }; }
sim_or_local() { local l; l="$(sim_line "$1")"; if [ -n "$l" ]; then printf '%s\n' "$l"; elif { [ "$ACTION" != install ] && local_sim "$1"; } || { [ -n "$COMPOSE_FILE" ] && printf '%s' "$1" | grep -Eq '^[a-z0-9]+(-[a-z0-9]+)*$'; }; then printf '%s|%s||||||\n' "$1" "$1"; fi; }
# The Fuuz Marketplace's approved simulators. Each lives in its own repo (MARKET_OWNER/factory-sim-<name>, also its
# listing id); the listing's latest approved tag is the version, and that release's sim.txt (made by the SDK's
# fuuz-sim-build) describes it: id|title|ui|ports|needs|health|open|version|compose sha256|bundles|commit. The commit
# must be the one the listing's record says Fuuz approved for that version, so a release changed after approval is
# skipped. An approved simulator replaces the release table's line of the same id, and gets two more fields there:
# |<its release URL>|<compose sha256>, so its compose file comes from its own release (the compose pins its image by
# digest). Bundles follow what each simulator's sim.txt names.
market_listings() {   # the listings JSON on stdin -> "<listing id> <tag>" for factory-sim-* listings at a vX.Y.Z tag
  tr '{' '\n' | awk '
    /^[[:space:]]*$/ { next }
    /^[[:space:]]*"id"[[:space:]]*:/ { cur = ""; if ($0 ~ /^[[:space:]]*"id"[[:space:]]*:[[:space:]]*"factory-sim-[a-z0-9-]+"/) { cur = $0; sub(/^[[:space:]]*"id"[[:space:]]*:[[:space:]]*"/, "", cur); sub(/".*/, "", cur) } }
    { if (cur != "" && prev ~ /"latest"[[:space:]]*:[[:space:]]*$/ && $0 ~ /^[[:space:]]*"tag"[[:space:]]*:[[:space:]]*"v[0-9]+\.[0-9]+\.[0-9]+"/) {
        t = $0; sub(/^[[:space:]]*"tag"[[:space:]]*:[[:space:]]*"/, "", t); sub(/".*/, "", t); print cur, t; cur = "" }
      prev = $0 }'
}
approved_commit() {   # <listing id> <tag> -> the commit the listing's record says Fuuz approved for that tag
  curl -fsSL -m 20 "$MARKET/api/listings/$1" 2>/dev/null | tr ',{}' '\n\n\n' | awk -v want="$2" '
    /^[[:space:]]*"tag"[[:space:]]*:/ { t = $0; sub(/^[[:space:]]*"tag"[[:space:]]*:[[:space:]]*"/, "", t); sub(/".*/, "", t); cur = t }
    /^[[:space:]]*"commit"[[:space:]]*:[[:space:]]*"[0-9a-f]{40}"/ { if (cur == want) { c = $0; sub(/^[[:space:]]*"commit"[[:space:]]*:[[:space:]]*"/, "", c); sub(/".*/, "", c); print c; exit } }'
}
market_sims() {
  [ -n "$MARKET" ] || return 0
  local js lid tag base line id ver sha bundles commit b
  js="$(curl -fsSL -m 20 "$MARKET/api/listings" 2>/dev/null)" || { MARKET_DOWN=1; warn "Could not reach the Fuuz Marketplace ($MARKET), where the simulators come from: check the internet connection and try again."; return 0; }
  while read -r lid tag; do
    base="https://github.com/$MARKET_OWNER/$lid/releases/download/$tag"
    line="$(curl -fsSL -m 20 "$base/sim.txt" 2>/dev/null | head -1 | tr -d '\r')" || continue   # no sim.txt: a package-only release
    IFS='|' read -r id _ _ _ _ _ _ ver sha bundles commit <<<"$line"
    printf '%s' "$id" | grep -Eq '^[a-z0-9]+(-[a-z0-9]+)*$' && [ "v$ver" = "$tag" ] && printf '%s' "$sha" | grep -Eq '^[0-9a-f]{64}$' || continue
    if ! printf '%s' "$commit" | grep -Eq '^[0-9a-f]{40}$' || [ "$commit" != "$(approved_commit "$lid" "$tag")" ]; then
      warn "$lid $tag: its release is not the commit Fuuz approved, so it is skipped"; continue
    fi
    SIMS="$(printf '%s\n' "$SIMS" | grep -v "^$id|" || true)
$(printf '%s' "$line" | cut -d'|' -f1-7)|$base|$sha"
    BUNDLES="$(printf '%s\n' "$BUNDLES" | awk -F'|' -v id="$id" -v want=" $bundles " 'BEGIN { OFS = "|" } NF >= 3 {
      n = split($3, a, " "); out = ""; for (i = 1; i <= n; i++) { if (a[i] != id) { out = out (out == "" ? "" : " ") a[i] } }
      if (index(want, " " $1 " ")) { out = out (out == "" ? "" : " ") id }
      $3 = out; print }')"
  done < <(printf '%s' "$js" | market_listings)
  SIMS="$(printf '%s\n' "$SIMS" | grep . | sort)"
}
MARKET_DOWN=""
# an id the list doesn't have: a typo, or (the marketplace unreachable) every simulator
unknown_sim() {
  if [ -n "$MARKET_DOWN" ]; then say "Can't $ACTION '$1' now: the Fuuz Marketplace, which lists the simulators, did not answer (see above)."
  else say "Unknown simulator '$1'. --list shows them."; fi
  exit 2
}
bundle_line() { printf '%s\n' "$BUNDLES" | grep "^$1|" || true; }
# The release's bundles (bundles.txt: id|title|, plain lines that need no JSON parser); their simulators are filled in
# from what each marketplace simulator's sim.txt names
if [ "$ACTION" != status ]; then
  BUNDLES="$(curl -fsSL -m 20 "$BASE_URL/bundles.txt" 2>/dev/null | grep '^[a-z0-9-]*|' || true)"
  market_sims
fi
if [ "$ACTION" = list ]; then
  say '  Simulators:'; printf '%s\n' "$SIMS" | while IFS='|' read -r id title _; do printf '    %-20s %s\n' "$id" "$title"; done
  if [ -n "$BUNDLES" ]; then say '  Bundles (--bundle <id>):'; printf '%s\n' "$BUNDLES" | while IFS='|' read -r id title list; do printf '    %-20s %s: %s\n' "$id" "$title" "$list"; done; fi
  printf '  %-22s %s\n' gateway 'Fuuz sims gateway (installed with the first simulator)' panel "Launch panel, $PANEL_URL (installed with the first simulator)"
  exit 0
fi
# no simulator named: ask, from a numbered list of the bundles and the simulators
pick() {
  [ -r /dev/tty ] && [ "$YES" = 0 ] || { say 'Which simulators? install.sh <name>[,<name>], install.sh all, or --bundle <bundle>. --list shows them.'; exit 2; }
  local i=0 ids=() bids=() id title list a w out=""
  printf '\n  Install which simulators?\n'
  if [ -n "$BUNDLES" ]; then
    printf '\n  Bundles\n'
    while IFS='|' read -r id title list; do [ -n "$id" ] || continue; i=$((i + 1)); bids+=("$id")
      printf '   b%-3s %-36s %s\n' "$i" "$title" "$(printf '%s' "$list" | wc -w | tr -d ' ') simulators: $list"; done <<<"$BUNDLES"
  fi
  printf '\n  Simulators\n'; i=0
  while IFS='|' read -r id title _; do [ -n "$id" ] || continue; i=$((i + 1)); ids+=("$id"); printf '   %-4s %-20s %s\n' "$i" "$id" "$title"; done <<<"$SIMS"
  printf '\n'
  read -r -p "    Numbers (e.g. 1 4 7), a bundle (b1), names, or all: " a </dev/tty || a=""
  for w in $(printf '%s' "$a" | tr ',' ' '); do
    case "$w" in
      all) out="all"; break;;
      b[0-9]*) [ "${w#b}" -ge 1 ] 2>/dev/null && [ "${w#b}" -le "${#bids[@]}" ] && out="$out $(bundle_line "${bids[$((${w#b} - 1))]}" | cut -d'|' -f3)" || { say "No bundle $w."; exit 2; };;
      [0-9]*) [ "$w" -ge 1 ] 2>/dev/null && [ "$w" -le "${#ids[@]}" ] && out="$out ${ids[$((w - 1))]}" || { say "No simulator $w."; exit 2; };;
      *) if [ -n "$(sim_line "$w")" ]; then out="$out $w"; elif [ -n "$(bundle_line "$w")" ]; then out="$out $(bundle_line "$w" | cut -d'|' -f3)"; else say "Unknown: $w. --list shows them."; exit 2; fi;;
    esac
  done
  [ -n "$out" ] || { say 'Nothing picked.'; exit 2; }
  SIM="$(printf '%s' "$out" | xargs | tr ' ' ',')"
}
if [ "$ACTION" = install ] && [ -n "$BUNDLE" ]; then
  for b in $(printf '%s' "$BUNDLE" | tr ',' ' '); do
    [ -n "$(bundle_line "$b")" ] || { say "Unknown bundle '$b'.$([ -z "$BUNDLES" ] && echo " This release lists no bundles (could not read $BASE_URL/bundles.txt).") --list shows them."; exit 2; }
    SIM="${SIM:+$SIM,}$(bundle_line "$b" | cut -d'|' -f3 | tr ' ' ',')"
  done
fi
# --remote-access / --local-only / --port with nothing to install: apply them to what is installed
[ "$ACTION" = install ] && [ -z "$SIM" ] && { [ -n "$ACCESS" ] || [ -n "$PORT_ARG" ] || [ -n "$SHORTCUTS_ARG" ]; } && ACTION=access
[ "$ACTION" = install ] && [ -z "$SIM" ] && pick
case "$ACTION" in install|uninstall|reset|wipe-data)
  [ -n "$SIM" ] || { say "Which simulator? install.sh <name>. --list shows them."; exit 2; }
  if [ "${SIM#*,}" != "$SIM" ]; then
    # a list holds simulators; an uninstall list may also name the gateway, panel and broker
    for id in $(printf '%s' "$SIM" | tr ',' ' '); do
      [ -n "$(sim_or_local "$id")" ] || { [ "$ACTION" = uninstall ] && case "$id" in gateway|panel|broker) true;; *) false;; esac; } \
        || unknown_sim "$id"
    done
  elif [ "$SIM" != gateway ] && [ "$SIM" != panel ] && [ "$SIM" != all ] && ! { [ "$SIM" = broker ] && [ "$ACTION" != install ]; } && [ -z "$(sim_or_local "$SIM")" ]; then
    unknown_sim "$SIM"
  fi
  if [ "$ACTION" = wipe-data ] && { [ "$SIM" = gateway ] || [ "$SIM" = broker ] || [ "$SIM" = panel ]; }; then
    say "--wipe-data is for a simulator (or all). The gateway's queue is in its console: $SIM keeps no database."; exit 2
  fi;;
esac
# the simulators this install run starts: one, a comma-separated list, or all of them
TARGETS=""
if [ "$ACTION" = install ] && [ "$SIM" != gateway ] && [ "$SIM" != panel ]; then
  if [ "$SIM" = all ]; then TARGETS="$(printf '%s\n' "$SIMS" | cut -d'|' -f1 | tr '\n' ' ')"
  else TARGETS="$(printf '%s' "$SIM" | tr ',' '\n' | awk 'NF && !seen[$0]++' | tr '\n' ' ')"; fi
fi
TARGET_COUNT=$(printf '%s\n' $TARGETS | grep -c . || true)
[ -n "$COMPOSE_FILE" ] && [ "$TARGET_COUNT" -gt 1 ] && { say '--compose-file is for one simulator.'; exit 2; }
OS="$(uname -s)"
# macOS: Docker Desktop puts its CLI in ~/.docker/bin unless it was given the password for /usr/local/bin, and adds that
# folder to PATH only in ~/.zprofile (or the profile of the shell it saw), so bash, a Terminal opened before Docker was
# set up, or Docker Desktop installed by this run finds no docker. OrbStack and Rancher Desktop keep theirs apart too.
docker_path() {
  [ "$OS" = Darwin ] || return 0
  command -v docker >/dev/null 2>&1 && return 0
  local d; for d in "$HOME/.docker/bin" /usr/local/bin /opt/homebrew/bin "$HOME/.orbstack/bin" "$HOME/.rd/bin" /Applications/Docker.app/Contents/Resources/bin; do
    [ -x "$d/docker" ] && { PATH="$d:$PATH"; export PATH; return 0; }
  done; return 0
}
docker_path
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"
DOCKER="docker"   # becomes "sudo docker" on Linux until the user's docker group membership takes effect

HEADING='Fuuz equipment simulators'
[ -n "$(sim_line "$SIM")" ] && IFS='|' read -r _ HEADING _ _ <<<"$(sim_line "$SIM")" && HEADING="Fuuz equipment simulator: $HEADING"
[ "$TARGET_COUNT" -gt 1 ] && HEADING="Fuuz equipment simulators: $TARGET_COUNT to install"
printf '\n  %s\n  ------------------------------------------------------------\n' "$HEADING"

engine_up() { $DOCKER version --format '{{.Server.Version}}' >/dev/null 2>&1; }
wait_engine() {
  local n=0; printf '    waiting for Docker to start'
  while [ $n -lt "${1:-150}" ]; do docker_path; engine_up && { printf '\n'; return 0; }; printf '.'; sleep 2; n=$((n + 1)); done
  printf '\n'; return 1
}
find_engine() { command -v docker >/dev/null 2>&1 && { engine_up || { [ "$OS" = Linux ] && DOCKER="sudo docker" && engine_up; }; }; }
need_docker() { find_engine || fail 'Docker is not running. Start it and try again.'; }

# a compose project: the gateway, or one simulator. use_project <id> sets P_* for the helpers below.
use_project() {
  P_ID="$1"
  if [ "$1" = gateway ]; then
    P_BASE=""; P_SHA=""
    P_TITLE='Fuuz sims gateway'; P_NAME=$GW_PROJECT; P_DIR="$ROOT/gateway"; P_ASSET=gateway.compose.yml; P_LOCAL="$GATEWAY_COMPOSE_FILE"
    P_PORTS="$GATEWAY_PORT $CONSOLE_PORT"; P_UI=""; P_URL="$GW_URL"; P_HEALTH="$GW_URL"; P_NEEDS=""; P_CONNECT=0
  elif [ "$1" = panel ]; then
    P_BASE=""; P_SHA=""
    P_TITLE='Simulator launch panel'; P_NAME=fuuz-sims-panel; P_DIR="$ROOT/panel"; P_ASSET=panel.compose.yml; P_LOCAL="$PANEL_COMPOSE_FILE"
    P_PORTS="$PANEL_PORT"; P_UI="$PANEL_PORT"; P_URL="$PANEL_URL"; P_HEALTH="http://localhost:$PANEL_PORT/health"; P_NEEDS=""; P_CONNECT=0
  elif [ "$1" = broker ]; then
    P_BASE=""; P_SHA=""
    P_TITLE='Plant-floor MQTT broker'; P_NAME=fuuz-sims-broker; P_DIR="$ROOT/broker"; P_ASSET=broker.compose.yml; P_LOCAL="$BROKER_COMPOSE_FILE"
    P_PORTS="1883 9001"; P_UI=""; P_URL="mqtt://localhost:1883"; P_HEALTH=""; P_NEEDS=""; P_CONNECT=0
  else
    # health / open: for the few without the simulator UI (its Connect to Fuuz page) on the UI port
    # P_BASE / P_SHA: a marketplace simulator's own release and its compose file's SHA-256 (empty for the suite's)
    IFS='|' read -r _ P_TITLE P_UI P_PORTS P_NEEDS P_HEALTH P_OPEN P_BASE P_SHA <<<"$(sim_or_local "$1")"
    P_CONNECT=1; [ -n "$P_OPEN" ] && P_CONNECT=0
    P_NAME="fuuz-sim-$1"; P_DIR="$ROOT/$1"; P_ASSET="$1.compose.yml"; P_LOCAL="$COMPOSE_FILE"
    P_URL="http://localhost:$P_UI${P_OPEN:-/#connect}"; P_HEALTH="http://localhost:$P_UI${P_HEALTH:-/api/health}"
    if [ -z "$P_UI" ]; then   # a simulator the lists don't name: what Docker publishes for it
      P_PORTS="$($DOCKER ps --filter "label=com.docker.compose.project=$P_NAME" --format '{{.Ports}}' 2>/dev/null \
        | tr ',' '\n' | sed -n 's/.*:\([0-9]*\)->.*/\1/p' | sort -un | tr '\n' ' ' | sed 's/ $//' || true)"
      P_URL="ports ${P_PORTS:-none}"; P_HEALTH=""
    fi
  fi
  P_LABEL="label=com.docker.compose.project=$P_NAME"
}
# the settings go into the project's .env too (Compose reads it from the compose file's folder), so they hold when the
# docker command runs through sudo, which drops the environment
compose() { [ -d "$P_DIR" ] && printf 'SIMS_BIND=%s\nPANEL_PORT=%s\n' "$SIMS_BIND" "$PANEL_PORT" > "$P_DIR/.env"; $DOCKER compose -p "$P_NAME" -f "$P_DIR/docker-compose.yml" "$@"; }
running() { [ -n "$($DOCKER ps -q --filter "$P_LABEL")" ]; }
# a container of the project that is not running (after a Docker restart, say): the stack needs `up` again. A one-off
# container that finished its job (restart "no", exit code 0, such as the gateway's init) does not count: re-applying the
# stack for it would recreate the paired gateway whenever the release's compose file differs from the installed one
stopped() {
  ids="$($DOCKER ps -aq --filter "$P_LABEL" --filter status=exited --filter status=created --filter status=dead)"
  [ -n "$ids" ] || return 1
  # shellcheck disable=SC2086
  $DOCKER inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.HostConfig.RestartPolicy.Name}}' $ids | grep -Eqv '^exited 0 (no)?$'
}
# the shared projects the installed simulators still need
needed() { installed | while read -r id; do sim_line "$id" | cut -d'|' -f5 | tr ' ' '\n'; done | grep . | sort -u || true; }
start_shared() {  # id what: start a shared project (the gateway, the broker) unless it is already running
  use_project "$1"
  if [ -f "$P_DIR/docker-compose.yml" ] && running && ! stopped; then
    step "$P_TITLE"
    # the broker takes the release's compose while it runs (compose recreates it only when that changed); the paired
    # gateway is left alone (install.sh gateway repairs it)
    if [ "$1" = broker ]; then get_compose; ensure_network; start_project; else ok running; fi
    return 0
  fi
  step "Starting the $2"
  check_ports
  get_compose                          # the current stack definition (a failed or older install may have left another)
  ensure_network
  start_project
}
# installed = Docker has containers for it (compose project fuuz-sim-<id>), the same test the launch panel uses. The panel
# keeps its compose files in its own volume, so a folder under $ROOT says nothing: the panel may have removed the simulator
# since, or installed it without one
installed() { $DOCKER ps -a --filter label=com.docker.compose.project --format '{{.Label "com.docker.compose.project"}}' \
  | sed -n 's/^fuuz-sim-\([a-z0-9-]*\)$/\1/p' | sort -u; true; }
# what --sim all --uninstall removes: the installed simulators, and the ones the launch panel removed earlier (its Remove
# keeps the data) or an older install left a folder for. Their volumes count only with --remove-data
leftover() { local projects vols=''
  projects="$($DOCKER ps -a --filter label=com.docker.compose.project --format '{{.Label "com.docker.compose.project"}}' | sort -u)"
  [ "$REMOVE_DATA" = 1 ] && vols="$({ $DOCKER volume ls --filter label=com.docker.compose.project --format '{{.Label "com.docker.compose.project"}}'
    $DOCKER volume ls -q | sed -n 's/^\(fuuz-sim-[a-z0-9-]*\)_.*/\1/p'; } | sort -u)"
  { printf '%s\n%s\n' "$projects" "$vols" | sed -n 's/^fuuz-sim-\([a-z0-9-]*\)$/\1/p'
    for d in "$ROOT"/*/; do [ -d "$d" ] && basename "$d"; done | grep -vxE 'gateway|panel|broker' | grep -E '^[a-z0-9]+(-[a-z0-9]+)*$'; } | sort -u; true; }
# before acting on an installed simulator: its compose file, from the release when the launch panel installed it
use_installed() {
  [ -n "$($DOCKER ps -aq --filter "$P_LABEL")" ] || { warn "$P_ID is not installed"; return 1; }
  [ -f "$P_DIR/docker-compose.yml" ] || get_compose
}
# the image id each of the project's containers runs (not its tag), to remove what an update or uninstall leaves behind
project_images() { local c; c="$($DOCKER ps -aq --filter "$P_LABEL")"; [ -z "$c" ] || $DOCKER inspect -f '{{.Image}}' $c | sort -u; }
remove_images() {  # ids on stdin -> prints the bytes freed
  local id size freed=0
  while read -r id; do [ -n "$id" ] || continue
    size="$($DOCKER image inspect -f '{{.Size}}' "$id" 2>/dev/null || echo 0)"
    $DOCKER image rm "$id" >/dev/null 2>&1 && freed=$((freed + size))    # refused while another container uses it: fine
  done
  echo "$freed"
}
# the volumes a project keeps database data in: a service names them in its label fuuz.sims.database-volumes
# (comma separated compose volume names), so a simulator added later only needs the label
database_volumes() {
  local c; for c in $($DOCKER ps -aq --filter "$P_LABEL"); do
    $DOCKER inspect -f '{{index .Config.Labels "fuuz.sims.database-volumes"}}' "$c" 2>/dev/null
  done | tr ',' '\n' | sed 's/^ *//; s/ *$//' | grep -v '^<no value>$' | grep . | sed "s/^/${P_NAME}_/" | sort -u || true
}
# the sign-in a simulator's own page asks for (a database console, say): its compose label fuuz.sims.sign-in
sign_in() { [ -f "$P_DIR/docker-compose.yml" ] && sed -n 's/^[[:space:]]*fuuz\.sims\.sign-in:[[:space:]]*"\{0,1\}\([^"]*\)"\{0,1\}[[:space:]]*$/\1/p' "$P_DIR/docker-compose.yml" | head -1; true; }
# bytes in a volume (read through a throwaway busybox, the image the gateway stack already has)
volume_bytes() { local k; k="$($DOCKER run --rm -v "$1:/v:ro" busybox:1.37 du -sk /v 2>/dev/null | awk '{print $1}')"; echo $(( ${k:-0} * 1024 )); }
volumes_bytes() { local v t=0; for v in "$@"; do t=$(( t + $(volume_bytes "$v") )); done; echo "$t"; }
size() { awk -v b="$1" 'BEGIN { if (b >= 1073741824) printf "%.1f GB", b / 1073741824; else printf "%d MB", b / 1048576 }'; }

# The release's SHA256SUMS, read once. A download is checked against it when the release has one and this computer has
# sha256sum or shasum; a file the list does not name (a local compose file, an older release) is not checked.
SUMS="" SUMS_READ=0
sha_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'; fi; }
checksum_ok() {   # file, release asset name
  local want got
  if [ "$SUMS_READ" = 0 ]; then SUMS_READ=1; SUMS="$(curl -fsSL -m 20 "$BASE_URL/SHA256SUMS" 2>/dev/null || true)"; fi
  [ -n "$SUMS" ] || return 0
  want="$(printf '%s\n' "$SUMS" | awk -v f="$2" '$2 == f { print $1; exit }')"
  [ -n "$want" ] || return 0
  got="$(sha_of "$1")"
  [ -n "$got" ] || return 0
  [ "$got" = "$want" ]
}
get_compose() {
  local fresh=""; [ -d "$P_DIR" ] || fresh=1
  mkdir -p "$P_DIR"
  if [ -n "$P_LOCAL" ]; then cp "$P_LOCAL" "$P_DIR/docker-compose.yml"
  else   # to a temp file first, so a failed download never leaves a broken compose
    local from="${P_BASE:-$BASE_URL}" got
    curl -fsSL -o "$P_DIR/docker-compose.yml.download" "$from/$P_ASSET" || { rm -f "$P_DIR/docker-compose.yml.download"; [ -z "$fresh" ] || rmdir "$P_DIR" 2>/dev/null; fail "Could not download $from/$P_ASSET. Check the internet connection and try again."; }
    if [ -n "$P_SHA" ]; then   # a marketplace simulator: its release's sim.txt names the compose file's SHA-256
      got="$(sha_of "$P_DIR/docker-compose.yml.download")"
      [ -z "$got" ] || [ "$got" = "$P_SHA" ] || { rm -f "$P_DIR/docker-compose.yml.download"; [ -z "$fresh" ] || rmdir "$P_DIR" 2>/dev/null; fail "$P_ASSET does not match its release's checksum (sim.txt): the download was damaged or changed on the way. Nothing was installed from it. Try again, and if it repeats, report it."; }
    fi
    [ -n "$P_SHA" ] || checksum_ok "$P_DIR/docker-compose.yml.download" "$P_ASSET" || { rm -f "$P_DIR/docker-compose.yml.download"; [ -z "$fresh" ] || rmdir "$P_DIR" 2>/dev/null; fail "$P_ASSET does not match the release's checksum (SHA256SUMS): the download was damaged or changed on the way. Nothing was installed from it. Try again, and if it repeats, report it."; }
    mv -f "$P_DIR/docker-compose.yml.download" "$P_DIR/docker-compose.yml"
  fi
  ok "$P_DIR/docker-compose.yml"
}
port_busy() {
  if command -v ss >/dev/null 2>&1; then ss -ltn "sport = :$1" | grep -q LISTEN   # Linux
  elif command -v lsof >/dev/null 2>&1; then lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1   # macOS
  else return 1; fi
}
check_ports() {
  if running; then ok "in use by this install: $P_PORTS"; return; fi
  local BUSY="" p
  for p in $P_PORTS; do port_busy "$p" && BUSY="$BUSY $p"; done
  [ -n "$BUSY" ] && fail "Port(s)$BUSY are already in use. Stop whatever uses them (an older simulator or gateway?) and run this installer again."
  ok "free: $P_PORTS"
}
wait_http() {  # url what [tries]
  local n=0; printf '    waiting for %s' "$2"
  # any HTTP answer below 500 counts, even when the server then holds the connection open (QuestDB's / does)
  local code
  until code="$(curl -s -m 3 -o /dev/null -w '%{http_code}' "$1" 2>/dev/null || true)"; [ "${code:-000}" != 000 ] && [ "$code" -lt 500 ]; do
    n=$((n + 1)); [ $n -ge "${3:-60}" ] && { printf '\n'; return 1; }
    printf '.'; sleep 2
  done
  printf '\n'
}
ensure_network() {
  if ! $DOCKER network inspect plant-floor >/dev/null 2>&1; then
    # (another installer may have created it meanwhile)
    $DOCKER network create --subnet 172.30.0.0/24 plant-floor >/dev/null 2>&1 || $DOCKER network inspect plant-floor >/dev/null 2>&1 || fail 'Could not create the Docker network plant-floor (172.30.0.0/24). Another network may use that range: docker network ls'
    ok 'network plant-floor created'
  else ok 'network plant-floor'; fi
}
start_project() {  # compose up, then drop the images the old containers ran
  local before now old f
  before="$(project_images)"
  compose up -d --remove-orphans || fail "docker compose up failed. See: docker compose -p $P_NAME logs"
  now="$(project_images)"
  old="$(printf '%s\n' "$before" | grep -vxF -f <(printf '%s\n' "$now") || true)"
  if [ -n "$old" ]; then f="$(printf '%s\n' "$old" | remove_images)"; [ "$f" -gt 0 ] && ok "removed the previous images ($(size "$f"))"; fi
  true
}
# a project's volumes: the ones Compose labeled, and any named <project>_<volume> that was made another way (restored
# from a backup, an older Docker), which Compose then uses without labeling
project_volumes() { { $DOCKER volume ls -q --filter "$P_LABEL"; $DOCKER volume ls -q | awk -v p="${P_NAME}_" 'index($0, p) == 1'; } | sort -u; }
remove_project() {
  step "Removing $P_TITLE"
  local imgs left vols f
  imgs="$(project_images)"
  # rm -v first: an image's own VOLUMEs (anonymous, like mosquitto's /mosquitto/log) go with their containers; named
  # volumes (the data) stay unless --remove-data
  [ -f "$P_DIR/docker-compose.yml" ] && [ -n "$($DOCKER ps -aq --filter "$P_LABEL")" ] && { compose rm -s -f -v >/dev/null 2>&1; compose down --remove-orphans || warn 'compose down failed'; }
  # by the compose project label too, so this works when the install folder is already gone (an earlier uninstall)
  left="$($DOCKER ps -aq --filter "$P_LABEL")"; [ -n "$left" ] && $DOCKER rm -f -v $left >/dev/null
  ok 'containers removed'
  if [ "$REMOVE_DATA" = 1 ]; then
    vols="$(project_volumes)"; [ -n "$vols" ] && $DOCKER volume rm $vols >/dev/null
    [ "$P_ID" = gateway ] && ok 'gateway pairing deleted (pair it again after the next install)' || { [ "$P_ID" = broker ] && ok 'retained broker messages deleted'; } || ok 'simulator settings deleted'
  elif [ "$P_ID" = gateway ]; then say '    The gateway pairing is kept (Docker volumes). --remove-data deletes it.'
  else say '    The simulator settings are kept (Docker volumes). --remove-data deletes them.'; fi
  if [ "$REMOVE_IMAGES" = 1 ]; then f="$(printf '%s\n' "$imgs" | remove_images)"; ok "images removed ($(size "$f") freed)"; fi
  rm -rf "$P_DIR"
  case "$P_ID" in panel) remove_shortcut "$SC_PANEL" panel;; gateway) remove_shortcut "$SC_GATEWAY" gateway; remove_shortcut "$SC_CONSOLE" gateway-console;; esac; true
}

case "$ACTION" in
  access)   # --remote-access / --local-only / --port alone: save them and re-apply every running project
    save_settings
    # --desktop-shortcuts / --no-desktop-shortcuts alone: only the shortcuts change, no container is touched
    if [ -z "$ACCESS" ] && [ -z "$PORT_ARG" ]; then step 'Shortcuts'; sync_shortcuts; exit 0; fi
    need_docker
    export SIMS_RELEASE_BASE="$BASE_URL"
    FAILED=""
    for id in gateway broker panel $(installed); do
      use_project "$id"
      running || continue              # only what runs: a stopped or never-started one picks the setting up when it starts
      step "$P_TITLE"
      get_compose                      # the release's compose: one installed before SIMS_BIND publishes on every interface
      ensure_network
      if ! compose up -d --remove-orphans; then warn "$P_TITLE: docker compose up failed"; FAILED="${FAILED:+$FAILED, }$P_TITLE"; fi
    done
    sync_shortcuts                   # a new panel port, or --desktop-shortcuts / --no-desktop-shortcuts with it
    access_note
    say "    Launch panel: $PANEL_URL"
    [ -n "$FAILED" ] && { warn "Not updated: $FAILED. See: docker compose -p <project> logs"; exit 1; }
    exit 0;;

  status)
    need_docker
    access_note
    for id in gateway panel broker $({ printf '%s\n' "$SIMS" | cut -d'|' -f1; installed; } | grep . | sort -u); do
      use_project "$id"
      rows="$($DOCKER ps -a --filter "$P_LABEL" --format '{{.State}} {{.Names}}' | grep -vE -- '-(init|[a-z-]*sysctl)-[0-9]+$' || true)"
      if [ -z "$rows" ]; then [ "$id" = gateway ] && printf '  %-16s not installed\n' "$id"; continue; fi
      where="$P_URL"; [ "$id" = gateway ] && where="$GW_URL  console $GW_CONSOLE"
      printf '  %-16s %s/%s running   %s\n' "$id" "$(printf '%s\n' "$rows" | grep -c '^running ' || true)" "$(printf '%s\n' "$rows" | wc -l | tr -d ' ')" "$where"
      si="$(sign_in)"; [ -z "$si" ] || printf '  %-16s sign in: %s\n' '' "$si"
      db="$(database_volumes)"
      # shellcheck disable=SC2086
      [ -z "$db" ] || printf '  %-16s database %s (%s --wipe-data empties it)\n' '' "$(size "$(volumes_bytes $db)")" "$id"
    done
    imgs="$($DOCKER images --format '{{.Repository}}:{{.Tag}}  {{.Size}}' | grep -E 'plant-sim-|native-app-device-gateway' || true)"
    [ -n "$imgs" ] && { say ''; say '  images:'; printf '%s\n' "$imgs" | sed 's/^/    /'; }
    exit 0;;

  update-gateway)
    need_docker
    use_project gateway
    step 'Updating the Fuuz sims gateway'
    get_compose                          # the current stack definition too (console, proxy)
    ensure_network
    img="$(compose config --images | grep device-gateway | head -1)"
    was="$($DOCKER image inspect -f '{{.Id}}' "$img" 2>/dev/null || true)"
    before="$(project_images)"
    compose pull || fail 'docker compose pull failed'
    now="$($DOCKER image inspect -f '{{.Id}}' "$img" 2>/dev/null || true)"
    if [ -n "$was" ] && [ "$was" != "$now" ]; then
      # the drivers volume holds the old image's drivers, and a named volume is only filled from the image when empty
      compose rm -sf console gateway || true
      $DOCKER volume rm "${P_NAME}_gateway-drivers" >/dev/null 2>&1 || true
      ok 'new gateway version: its drivers are refreshed'
    elif [ -n "$was" ]; then ok 'the gateway image is already the latest'; fi
    start_project
    old="$(printf '%s\n' "$before" | grep -vxF -f <(project_images; echo) || true)"
    [ -n "$old" ] && printf '%s\n' "$old" | remove_images >/dev/null
    wait_http "$GW_URL" 'the gateway' || fail "The gateway did not answer on $GW_URL. See: docker compose -p $P_NAME logs gateway"
    ok "gateway running: $GW_URL (the pairing is kept)"
    exit 0;;

  uninstall)
    if find_engine; then
      # a list: its simulators first, then the gateway, panel or broker it names
      ids=""; shared=""
      for id in $(printf '%s' "$SIM" | tr ',' '\n' | awk 'NF && !seen[$0]++'); do
        if [ -n "$(sim_or_local "$id")" ]; then ids="$ids $id"; else shared="$shared $id"; fi
      done
      ids="${ids# }$shared"; [ "$SIM" = all ] && ids="$(leftover) broker panel gateway"
      # (pattern) in a case inside $( ): macOS's bash 3.2 reads a bare pattern's ) as the end of the substitution
      still="$(installed | while read -r i; do case " $ids " in (*" $i "*) ;; (*) printf '%s ' "$i";; esac; done)"
      if [ "$SIM" != all ] && [ -n "$still" ]; then case " $ids " in *" gateway "*) warn "Simulators still use the gateway: $still- they keep running but cannot reach Fuuz.";; esac; fi
      for id in $ids; do
        use_project "$id"
        # the shared projects too when only their volumes are left (an earlier uninstall kept the data): --remove-data deletes them
        if [ "$SIM" != all ] || [ -n "$(sim_or_local "$id")" ] || [ -d "$P_DIR" ] || [ -n "$($DOCKER ps -aq --filter "$P_LABEL")" ] \
          || { [ "$REMOVE_DATA" = 1 ] && [ -n "$(project_volumes)" ]; }; then remove_project; fi
      done
      # a simulator's uninstall leaves the broker if no other installed simulator needs it, so remove it too
      if [ "$SIM" != all ] && [ -d "$ROOT/broker" ] && ! needed | grep -qx broker; then
        for id in $ids; do [ -n "$(sim_or_local "$id")" ] && { use_project broker; remove_project; break; }; done
      fi
      [ "$SIM" = all ] && [ "$REMOVE_IMAGES" = 0 ] && say '    The images are kept (faster to reinstall). --remove-images deletes them.'
      # everything: the plant-floor network (unless something else still uses it) and this computer's settings
      if [ "$SIM" = all ] && [ "$REMOVE_DATA" = 1 ]; then
        if $DOCKER network inspect plant-floor >/dev/null 2>&1; then
          if $DOCKER network rm plant-floor >/dev/null 2>&1; then ok 'network plant-floor removed'
          else warn 'The Docker network plant-floor is still used by other containers, so it is kept.'; fi
        fi
        if [ -f "$SETTINGS" ]; then rm -f "$SETTINGS"; ok 'settings removed'; fi
        rmdir "$ROOT" 2>/dev/null || true
      fi
    else warn 'Docker is not running: nothing to stop'; fi
    ok 'removed'; exit 0;;

  reset)
    need_docker
    ids="$(printf '%s' "$SIM" | tr ',' ' ')"; [ "$SIM" = all ] && ids="$(installed)"
    if [ "$SIM" = gateway ]; then ask 'Reset the gateway? This deletes its pairing, queue and proxy settings; pair it again in Fuuz afterwards.' n || exit 0; fi
    for id in $ids; do
      use_project "$id"
      use_installed || continue
      step "Resetting $P_TITLE"
      compose down -v --remove-orphans || fail 'docker compose down failed'
      ensure_network
      start_project
      [ -z "$P_HEALTH" ] || wait_http "$P_HEALTH" "$id" || fail "$id did not come back. See: docker compose -p $P_NAME logs"
      ok 'back to its first-start settings'
    done
    [ "$SIM" = all ] && say '    The gateway was not reset (it stays paired). install.sh gateway --reset unpairs it.'
    exit 0;;

  wipe-data)  # empty a simulator's database (when it has grown too big); its settings are kept
    need_docker
    ids="$(printf '%s' "$SIM" | tr ',' ' ')"; [ "$SIM" = all ] && ids="$(installed)"
    any=0
    for id in $ids; do
      use_project "$id"
      use_installed || continue
      vols="$(database_volumes)"
      if [ -z "$vols" ]; then [ "$SIM" = all ] || say "    $P_TITLE keeps no database: nothing to wipe. (--reset puts it back to its first-start settings.)"; continue; fi
      any=1
      # shellcheck disable=SC2086
      bytes="$(volumes_bytes $vols)"
      step "Wiping the database of $P_TITLE ($(size "$bytes"))"
      ask 'Delete everything its database holds? It starts again empty; its settings are kept.' || { say '    Skipped.'; continue; }
      compose down --remove-orphans || fail 'docker compose down failed'
      # shellcheck disable=SC2086
      $DOCKER volume rm $vols >/dev/null 2>&1 || warn "could not delete $(printf '%s ' $vols)(in use?)"
      ensure_network
      start_project
      [ -z "$P_HEALTH" ] || wait_http "$P_HEALTH" "$id" || fail "$id did not come back. See: docker compose -p $P_NAME logs"
      ok "database wiped ($(size "$bytes") freed); it fills again from now"
    done
    [ "$SIM" = all ] && [ "$any" = 0 ] && say '    None of the installed simulators keeps a database.'
    exit 0;;
esac

# ── 0. the first install asks the two network choices (later runs keep them; --port / --remote-access change them) ──
if [ "$FIRST_RUN" = 1 ] && [ "$YES" = 0 ] && [ -r /dev/tty ] && [ -z "$PORT_ARG" ] && [ -z "$ACCESS" ] && [ -z "$PANEL_PORT_FROM_ENV" ]; then
  step 'Network'
  say "    The launch panel serves every simulator's page on one port of this computer."
  read -r -p "    Port for the launch panel [$PANEL_PORT]: " a </dev/tty || a=""
  if [ -n "$a" ]; then
    case "$a" in *[!0-9]*) fail "Not a port number: $a";; esac
    { [ "$a" -ge 1024 ] && [ "$a" -le 65535 ]; } || fail "Pick a port from 1024 to 65535."
    PANEL_PORT="$a"; PANEL_URL="http://localhost:$PANEL_PORT/#/launch"
  fi
  say '    The simulators answer only this computer, which is all a Fuuz gateway installed here needs. Remote access opens'
  say '    them to other computers too (a gateway or client on another machine, an instructor checking this one).'
  ask 'Allow remote access?' n && SIMS_BIND=0.0.0.0
  export SIMS_BIND PANEL_PORT
fi
if [ -z "$DESKTOP_SHORTCUTS" ] && [ "$YES" = 0 ] && [ -r /dev/tty ]; then
  step 'Shortcuts'
  ask 'Add desktop shortcuts to the launch panel, the Fuuz gateway and its console?' && DESKTOP_SHORTCUTS=1 || DESKTOP_SHORTCUTS=0
fi
save_settings

# ── 1. this computer ───────────────────────────────────────────────────────────────────────────
step 'Checking this computer'
ARCH="$(uname -m)"
case "$OS" in
  Darwin) ok "macOS $(sw_vers -productVersion) ($ARCH)"; MEM_GB=$(( $(sysctl -n hw.memsize) / 1073741824 ));;
  Linux)  ok "$( (. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME") || echo Linux) ($ARCH)"; MEM_GB=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo) / 1048576 ));;
  *) fail "This installer is for macOS and Linux. On Windows use install.ps1.";;
esac
if [ "$MEM_GB" -lt 8 ]; then warn "$MEM_GB GB of memory: 8 GB or more is recommended for Docker."
elif [ "$TARGET_COUNT" -gt 5 ] && [ "$MEM_GB" -lt 16 ]; then warn "$MEM_GB GB of memory: 16 GB or more is recommended to run $TARGET_COUNT simulators at once."
else ok "$MEM_GB GB memory"; fi
FREE_GB=$(df -Pk "$HOME" | awk 'NR==2 {print int($4/1048576)}')
NEED_GB=10; [ "$TARGET_COUNT" -gt 1 ] && NEED_GB=$((9 + TARGET_COUNT))   # about 1 GB per extra simulator image
[ "$FREE_GB" -lt "$NEED_GB" ] && fail "Only $FREE_GB GB free. At least $NEED_GB GB is needed for Docker and the simulators."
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
# the gateway stack restarts its console with the gateway (depends_on restart: true): Compose 2.17 or newer
CV="$($DOCKER compose version --short 2>/dev/null | sed 's/^v//')"
case "$CV" in 0.*|1.*|2.[0-9]|2.[0-9].*|2.1[0-6]|2.1[0-6].*) fail "Docker Compose $CV is too old (2.17 or newer is needed). Update Docker (the docker-compose-plugin package) and run this installer again." ;; esac

# ── 3. the shared gateway ──────────────────────────────────────────────────────────────────────
use_project gateway
if [ "$SIM" = gateway ] && running; then step "$P_TITLE"; get_compose; ensure_network; start_project    # repair
else start_shared gateway 'shared Fuuz gateway (the first time downloads about 700 MB)'; fi
wait_http "$GW_URL" 'the gateway' 90 || fail "The gateway did not answer on $GW_URL. See: docker compose -p $GW_PROJECT logs"
ok "gateway running: $GW_URL (update it with --update-gateway)"
access_note

# ── the launch panel (every simulator of the release, live; Install, Remove and Update later without this installer) ──
export SIMS_RELEASE_BASE="$BASE_URL"     # where the panel reads the catalog and the composes: this installer's release
PANEL_OK=0
if [ "$NO_PANEL" = 0 ] || [ "$SIM" = panel ]; then
  use_project panel
  if [ -z "$P_LOCAL" ] && ! curl -fsSL -m 20 -o /dev/null "$BASE_URL/$P_ASSET" 2>/dev/null; then warn "This release has no launch panel ($P_ASSET)."
  elif running; then step "$P_TITLE"; get_compose; ensure_network; start_project; PANEL_OK=1    # every run: the release's panel (an update when it has a newer one)
  else
    if port_busy "$PANEL_PORT"; then    # another program has the panel's port: pick another one
      warn "Port $PANEL_PORT, the launch panel's, is in use by another program."
      [ "$YES" = 0 ] && [ -r /dev/tty ] || fail "Pick another port for the launch panel: run this installer again with --port <port>."
      read -r -p "    Another port for the launch panel: " a </dev/tty || a=""
      case "$a" in ''|*[!0-9]*) fail "Not a port number: '$a'. Run this installer again with --port <port>.";; esac
      PANEL_PORT="$a"; PANEL_URL="http://localhost:$PANEL_PORT/#/launch"; export PANEL_PORT; save_settings; use_project panel
    fi
    start_shared panel 'launch panel'; PANEL_OK=1
  fi
  if [ "$PANEL_OK" = 1 ]; then wait_http "$P_HEALTH" 'the launch panel' 30 && ok "launch panel: $PANEL_URL" || { warn "The launch panel did not answer. See: docker compose -p $P_NAME logs"; PANEL_OK=0; }; fi
fi

sync_shortcuts

if [ "$SIM" = panel ]; then
  [ "$PANEL_OK" = 1 ] || fail 'The launch panel did not start.'
  printf '\n  \033[32mLaunch panel: %s\033[0m\n' "$PANEL_URL"
  URL="$PANEL_URL"
elif [ "$SIM" = gateway ]; then
  printf '\n  \033[32mGateway installed. Pair it in Fuuz as sims-gateway: %s\n  Console (Fuuz connection / proxy, WAN cut): %s\033[0m\n' "$GW_URL" "$GW_CONSOLE"
  URL="$GW_URL"
else
  # ── 4. the simulators ────────────────────────────────────────────────────────────────────────
  # install_sim <id>: starts one simulator; stops the run on a port clash (fail); returns 1 when it started but did not
  # answer, so an install of several goes on with the others
  install_sim() {
    for n in $(sim_line "$1" | cut -d'|' -f5); do [ "$n" = broker ] && start_shared broker 'shared plant-floor MQTT broker'; done
    use_project "$1"
    [ "$TARGET_COUNT" -gt 1 ] && step "$P_TITLE ($1)"
    step 'Checking ports'
    check_ports
    step 'Getting the simulator'
    get_compose
    ensure_network
    step 'Starting the simulator'
    start_project
    # 0.2.0 and earlier ran a gateway per simulator: that gateway is gone (--remove-orphans); drop its volumes too
    for v in gateway-data gateway-drivers; do $DOCKER volume rm "${P_NAME}_$v" >/dev/null 2>&1 && ok "removed the old per-simulator gateway's $v"; done; true
    if [ -n "$P_HEALTH" ] && ! wait_http "$P_HEALTH" 'the simulator'; then   # none: --compose-file for a simulator the lists don't name
      [ "$TARGET_COUNT" -gt 1 ] && { warn "$P_TITLE did not answer on port $P_UI. See: docker compose -p $P_NAME logs"; return 1; }
      fail "The simulator did not answer on port $P_UI. See: docker compose -p $P_NAME logs"
    fi
    ok 'simulator running'
  }

  if [ "$TARGET_COUNT" -gt 1 ]; then
    STARTED="" FAILED=""
    for id in $TARGETS; do
      if install_sim "$id"; then STARTED="$STARTED$(printf '    %-44s %s' "$P_TITLE" "$P_URL")
"; else FAILED="${FAILED:+$FAILED,}$id"; fi
    done
    printf '\n  \033[32mInstalled %s of %s simulators:\n%s\033[0m' "$(printf '%s' "$STARTED" | grep -c .)" "$TARGET_COUNT" "$STARTED"
    [ -z "$FAILED" ] || warn "Did not answer: $FAILED. Run this installer again with $FAILED to retry."
    printf '\n  \033[32mNext: pair the gateway once in Fuuz as sims-gateway: %s\n  Then open each simulator'"'"'s page above and follow its Connect to Fuuz steps (install its package).\033[0m\n' "$GW_URL"
    [ "$PANEL_OK" = 1 ] && printf '  \033[32mLaunch panel (all of them live; install, remove and update more): %s\033[0m\n' "$PANEL_URL"
    say ''
    say "  Gateway console: $GW_CONSOLE"
    say "  Status:          run this installer with --status"
    say "  Remove them:     run this installer with all --uninstall (add --remove-images to free the disk space)"
    URL="$GW_URL"; [ "$PANEL_OK" = 1 ] && URL="$PANEL_URL"
  else
    install_sim "${TARGETS%% *}"
    URL="$P_URL"
    if [ "$P_CONNECT" = 1 ]; then printf '\n  \033[32mInstalled. Next: connect it to Fuuz. Your browser opens the steps at\n  %s\033[0m\n' "$URL"
    else printf '\n  \033[32mInstalled. It answers at\n  %s\033[0m\n' "$URL"; fi
    si="$(sign_in)"; [ -z "$si" ] || printf '  \033[32mSign in:    %s\033[0m\n' "$si"
    say ''
    say "  Gateway:    $GW_URL  (one for every simulator; console $GW_CONSOLE)"
    [ "$PANEL_OK" = 1 ] && say "  Panel:      $PANEL_URL  (install, remove and update simulators)"
    say "  Reset it:   run this installer with --reset"
    say "  Remove it:  run this installer with --uninstall (add --remove-images to free the disk space)"
  fi
fi
if [ "$NO_BROWSER" = 0 ]; then
  if [ "$OS" = Darwin ]; then open "$URL"; elif command -v xdg-open >/dev/null; then xdg-open "$URL" >/dev/null 2>&1 || true; fi
fi
