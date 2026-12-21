# Fuuz-style simulator console handoff

Branch: `feature/plant-sim-fuuz-console`, based on `worktree-plant-sim` at `04871e5a0a576e505bac5b3f3d11347f7d178c32`.
Only `external/plant-sim/ui/` changes. Agent A owns integration and deployment.

> **Kojo restyle (2026-12):** the console now uses the Kojo hub's tokens (binary/src/hub.html, the shared kit's
> variant P "amber + charcoal"), Roboto, and the Fuuz violet top bar. The identity band keeps its meaning and
> behaviour but is drawn in the platform's dark drawer charcoal (#1A1A1A) with an amber rule and an amber SIM mark
> instead of teal. The notes below describe the earlier restyle; its colour values are superseded.

The sticky identity band explicitly says LIVE PRODUCTION SIMULATOR, identifies the local hardware,
and distinguishes the console from Fuuz and a real plant. It stays above modal scrims and reserves its
measured height so dialogs cannot cover it. Running, paused, frozen, disconnected and stale views have
separate labels. The Fuuz-style chrome uses Roboto, Material elevation, four-pixel card corners, and
white / warm charcoal surfaces. Machine-state hues stay stable; Slow and Blocked now use dark ink.
Accessible tabs support arrow keys, Home and End. Scrollable activity tables accept keyboard focus.

## Host endpoint integration

The browser calls same-origin `GET /api/sim/host`, through the existing simulator proxy. No nginx,
simulator, gateway, network-control or publishing contracts were changed. The UI expects:

```json
{
  "hostLabel": "Demo workstation",
  "hostDescription": "Local production simulator hardware",
  "hostname": "SIM-PC",
  "os": "Linux",
  "cpu": "Processor model",
  "cores": 16,
  "memoryBytes": 34359738368,
  "uptimeSec": 90061,
  "dockerVersion": "27.0"
}
```

Normalization also supports `OS`, `cpuModel`, nested `os.{name,type,platform,release}`,
`cpu.{model,cores,logicalCores}`, `memory.{totalBytes,total}`, numeric `memory` (bytes),
`uptimeSeconds` / `uptime` (seconds), and `docker.version`. Labels are plain React text.
The host is polled independently every 30 seconds with an eight-second timeout. Failures preserve and
label last-known hardware; missing metadata never prevents any tab loading. An empty response object
is identified as incomplete instead of remaining in a loading state. Optional build-time
`VITE_SIM_HOST_LABEL` and `VITE_SIM_HOST_DESCRIPTION` provide operator-selected fallback labels.
The UI never infers hardware identity from the browser or URL.

The mock's `/host` explicitly identifies itself as a UI test fixture. Its CPU/OS/memory refer to the
local Node process environment, **not Craig's physical PC**. Agent A should verify the live endpoint's
field names and units, and that it reports the intended physical host rather than its container.
No live hardware or tenant session was used during this work.

## Reproduce

```sh
npm ci
CHROME_PATH=/usr/bin/chromium REQUIRE_BROWSER=1 npm test
npm run preview:mock -- --port 6191
# UI pipeline installed separately in the agent environment:
ui shot 'http://127.0.0.1:6191/?theme=light#floor' floor.png --viewport hmi --wait domcontentloaded
ui audit 'http://127.0.0.1:6191/?theme=dark#floor' --wait domcontentloaded --out axe.json
ui gallery . --port 6192
```

`npm test` builds, checks hardware normalization/state freshness, runs the existing API smoke and
nginx/QuestDB checks, exercises every tab in Chromium, then verifies the identity banner. Browser tests
are required when `REQUIRE_BROWSER=1`. No dependencies were added. `/opt/ui-tools/node_modules` and
`playwright-core` are now supported by the existing browser helper, with `CHROME_PATH` for system Chromium.
`SimulatorBanner.stories.jsx` covers ten identity states; `MachineStates.stories.jsx` covers all ten
machine states and five alarm severities in both themes. The static Stale story becomes stale after 15s.

## Evidence

Private report: `/home/claude/reports/plant-sim-restyle/plant-sim-restyle.html` and `.md`.
Screenshots: `screenshots/{before,after,diff}` (7 tabs × 2 themes × 3 viewports = 42 each), plus
`states/`. A local-only Ladle wrapper bound the gallery to 127.0.0.1 during capture.
Desktop 1440×900, laptop 1366×768, HMI 1920×1080. Tablet/phone banner wrapping was also checked.
The local live mock changes values and machine states between captures; diffs are visual evidence,
not a deterministic pixel-regression assertion.

Measured: all 14 tab/theme axe scans and both full machine-state fixture scans have zero violations.
Banner white/teal contrast 8.19:1; explanatory text 7.23:1. Lighthouse desktop Floor: performance 94,
accessibility 100, best practices 100, SEO 82 (local mock server). Scores are environment-specific;
manual axe review items and actual deployment performance remain outside automated certification.
