# Installing the simulators on a customer's computer

Every simulator runs in Docker, and they all share **one Fuuz device gateway** (`sims-gateway`). The installer checks
the computer, installs Docker if needed, starts the shared gateway the first time (and the shared MQTT broker for the
simulators that publish to it), starts the simulator, then opens its **Connect to Fuuz** page, which walks the customer
through pairing the gateway, installing the Fuuz package and opening the dashboard. Pair the gateway once; every
simulator installed after that is read through it.

## What the customer does

| | Windows 10 / 11 | macOS | Linux |
|---|---|---|---|
| Easiest | double-click `Install-Simulators.cmd` and pick from the list, `Install-<Bundle>Bundle.cmd` (e.g. `Install-Bootcamp301Bundle.cmd`), `Install-<simulator>.cmd`, or `Install-AllSimulators.cmd` | download `Install-<Bundle>Bundle-macOS.zip` (or `Install-Simulators-macOS.zip`, `Install-AllSimulators-macOS.zip`), double-click it, then double-click the `.command` inside. The first time, macOS says it can't verify the file: click **Done**, open System Settings → **Privacy & Security**, click **Open Anyway** and confirm (on macOS 14 and earlier: right-click the file → **Open**) | download `Install-<Bundle>Bundle-Linux.zip` (or the Simulators or AllSimulators one), unzip it and double-click the `.sh` inside; it opens a terminal window. If the file manager opens it as text instead, right-click → **Run as a Program** (GNOME Files: Preferences → Executable Text Files → **Ask what to do**) |
| One-liner | `& ([scriptblock]::Create((irm <base>/install.ps1)))` with nothing (pick from a list), `-Bundle bootcamp-301` or `-Sim enip-logix` (PowerShell) | `curl -fsSL <base>/install.sh \| bash -s -- [--bundle bootcamp-301 \| enip-logix]` | same as macOS |

How Docker, permissions, restarts, install folders, shortcuts, memory, the gateway on Apple silicon and ARM, and
remote access differ between the three is in the public README's
[Windows, macOS and Linux](marketplace/README.md#windows-macos-and-linux) table, and the simulators' Troubleshooting
tab (`ui/src/tabs/Troubleshooting.jsx`) gives the same fixes per system. Change them with the installers.

The installer downloads only what was picked. It also starts the **launch panel** (`http://localhost:7990`), where the
customer installs, removes, starts, stops and updates simulators afterwards without the installer (see below).

Then the browser opens `http://localhost:<ui port>/#connect`:

1. **Simulator running** (checked live)
2. **Gateway running** (checked live: the simulator calls `sims-gateway` on the plant-floor network)
3. **Pair the gateway**: open `http://localhost:5990`, sign in to Fuuz (email, password, domain), pick the tenant and keep
   the suggested gateway user email (**Create/Log in user** creates that user). The ID is always `sims-gateway`, the
   container's host name; there is nothing to type. One tenant per gateway: a second `sims-gateway` in a tenant takes
   over the first one's devices.
   Only the first time: later simulators find it paired.
4. **Install the Fuuz package** (download link, or the Marketplace listing)
5. **Give yourself the Plant Simulators role**
6. **See it live** (checked live: the gateway shows up as a client of the simulator), plus a link to the dashboard

Nothing here signs in to Fuuz or holds a token: the password goes to the gateway's own sign-in only.

## Commands

| Windows (`install.ps1`) | macOS / Linux (`install.sh`) | Does |
|---|---|---|
| `-Sim <sim>` | `<sim>` | install or update a simulator (and the gateway / broker it needs, if they are not running) |
| `-Sim all` | `all` | install or update every simulator, one after the other, then open the gateway to pair it once (16 GB memory recommended; a simulator that does not answer is listed at the end and the others go on) |
| `-Sim <sim>,<sim>` | `<sim>,<sim>` | install or update the simulators named |
| `-Sim <sim> -Reset` | `<sim> --reset` | back to its first-start settings (its volumes are recreated); the gateway stays paired |
| `-Sim all -Reset` | `all --reset` | every installed simulator back to first start: a learner's "start over" on the PC |
| `-Sim gateway -Reset` | `gateway --reset` | forget the gateway's pairing, queue and proxy settings (asks first); pair it again in Fuuz |
| `-Sim <sim> -WipeData` | `<sim> --wipe-data` | empty a simulator's database when it has grown too big (the historian's QuestDB); it starts again empty, its settings are kept. `-Sim all -WipeData` does every installed simulator that has one. `-Status` shows each database's size |
| `-UpdateGateway` | `--update-gateway` | pull the latest Fuuz gateway image (Docker never updates it by itself), refresh its drivers, restart it; keeps the pairing |
| `-Sim <sim> -Uninstall [-RemoveData] [-RemoveImages]` | `<sim> --uninstall [--remove-data] [--remove-images]` | remove a simulator; its settings stay unless `-RemoveData`, its image unless `-RemoveImages`. The broker goes with the last simulator that used it. |
| `-Sim all -Uninstall -RemoveData -RemoveImages` | `all --uninstall --remove-data --remove-images` | remove everything (simulators, broker, gateway, their data and images) and free the disk space |
| `-Sim gateway` | `gateway` | install or repair only the gateway |
| (nothing) | (nothing) | a numbered list of the release's simulators and bundles to pick from: numbers, `b<n>` for a bundle, names, or `all` |
| `-Bundle <bundle>` | `--bundle <bundle>` | install or update a ready-made set (`-List` shows them) |
| `-Sim panel` | `panel` | install or repair only the launch panel |
| `-NoPanel` | `--no-panel` | don't start the launch panel |
| `-Status` | `--status` | what is installed and running, and the images on disk |
| `-List` | `--list` | the simulators and bundles of the release |
| `-Port <port>` | `--port <port>` | the launch panel's port (default 7990; the first install asks). Remembered |
| `-RemoteAccess` | `--remote-access` | open every port to other computers (`SIMS_BIND=0.0.0.0`): see **Network** below. Remembered; alone, it re-applies everything installed |
| `-DesktopShortcuts` / `-NoDesktopShortcuts` | `--desktop-shortcuts` / `--no-desktop-shortcuts` | add (or remove) desktop shortcuts to the launch panel, the gateway's pairing page and the gateway console. The first install asks; the answer is remembered. Windows: `.url` files on the Desktop; macOS: `.webloc` files on the Desktop; Linux: `.desktop` launchers on the desktop and in the applications menu. Alone, it applies to what is installed |
| `-LocalOnly` | `--local-only` | back to this computer only (the default). Remembered; alone, it re-applies everything installed |

Also: `-Yes` / `--yes` (unattended), `-NoBrowser` / `--no-browser`, and for testing `-ComposeFile`,
`-GatewayComposeFile`, `-BrokerComposeFile` (local files instead of the release's). `GATEWAY_PORT` and `CONSOLE_PORT`
in the environment move the gateway's ports.

Updating a simulator is installing it again: the new compose is downloaded, the new image pulled, and the image the old
container ran is removed. The Fuuz gateway image is `:latest`, never pinned, so `-UpdateGateway` always gets the current
gateway.

## The shared gateway (`gateway.compose.yml`, project `fuuz-sims-gateway`)

| Service | Address | Host port | |
|---|---|---|---|
| gateway | 172.30.0.240 (`sims-gateway`) | 5990 | the Fuuz device gateway; `autoUpdate` off (it can't update itself in a container) |
| console | in the gateway's namespace | 4860 (`/ui`) | Fuuz connection (direct or through the proxy), WAN cut / restore, store-and-forward queue ([../gateway/console](../gateway/console/README.md)) |
| proxy | 172.30.0.241 | | Caddy, only used in proxy mode: for a self-hosted or development Fuuz whose API is not at `api.<sign-in address>` |
| dns | 172.30.0.242 | | CoreDNS, the gateway's resolver: proxied names → the proxy, everything else → Docker |

The pairing, the store-and-forward queue and the proxy settings live in its volumes. The shared MQTT broker
(`broker.compose.yml`, project `fuuz-sims-broker`, `mqtt-broker` at 172.30.0.51, ports 1883 and 9001) starts with the
first simulator that needs it (the MQTT factory and the AMR fleet).

**Watchdog.** Two Fuuz gateway drivers can stop for good: the Modbus TCP driver after its simulator restarts ("Modbus
client is disconnected" on every scan) and the TCP socket driver (torque) after a connection reset (nothing reaches
Fuuz while the device still answers). Only a gateway restart brings them back. The gateway's healthcheck
([../gateway/install/watchdog.sh](../gateway/install/watchdog.sh), embedded in the compose file) reads the drivers'
logs every 30 s and restarts the gateway after 5 minutes stuck; the pairing is kept. A second restart within 6 hours
waits 30 minutes, and each one after that waits twice as long (at most 4 hours), so a simulator that is really gone
cannot keep restarting it. While a driver is stuck, `docker ps` and the launch panel show the gateway as unhealthy;
`docker inspect --format "{{json .State.Health}}" fuuz-sims-gateway-gateway-1` says which device, and every restart is
listed in `sims-watchdog.log` in the gateway's data volume. Set `SIMS_WATCHDOG=report` (reports, never restarts) or
`off` before starting the stack to change it.

## Docker

| Found | Does |
|---|---|
| A running Docker engine (Docker Desktop, OrbStack, Colima, Rancher Desktop, Podman with the Docker API, Docker Engine) | uses it |
| Docker Desktop installed, not running | starts it and waits |
| Nothing, Windows | asks, shows the Docker Desktop license terms (free under 250 employees and USD 10M revenue), checks virtualization, installs WSL 2 if missing (one restart; the installer resumes after sign-in via RunOnce), installs Docker Desktop silently (`--accept-license --backend=wsl-2`), starts it |
| Nothing, macOS | asks, shows the license terms, downloads the right `Docker.dmg` (Apple silicon / Intel), installs with `install --accept-license`, starts it |
| Nothing, Linux | asks, installs Docker Engine with Docker's script (get.docker.com; free, no Desktop license), adds the user to the `docker` group |
| Linux on ARM (arm64) | nothing more: the Fuuz gateway image is amd64 only and Docker Engine there does not emulate it, so the gateway exits with `exec format error` until the amd64 emulator is installed (`docker run --privileged --rm tonistiigi/binfmt --install amd64`). Docker Desktop on Apple silicon emulates it by itself (slower) |

Also checked: 64-bit Windows 10 2004+, 8 GB memory (warning), 10 GB free disk, Linux-containers mode, Compose v2,
and every host port the simulator, gateway or broker publishes (unless it is already that project running).

## Simulators from their own repos (the Fuuz Marketplace)

Simulators are moving out of this repo, one at a time, into their own public repos `Fuuz-Deployment/factory-sim-<name>`
(topic `fuuz-factory-sim`), built on the [SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk). Each repo is also
the simulator's Fuuz Marketplace listing (the listing id is the repo name) and releases on its own: a `vX.Y.Z` tag runs
its tests, pushes `ghcr.io/fuuz-deployment/plant-sim-<id>:X.Y.Z` and publishes `sim.json`, `sim.txt`,
`<id>.compose.yml` and its `.fuuz` (made by the SDK's `fuuz-sim-build`).

The installers and the launch panel ask the marketplace (`SIMS_MARKETPLACE`, default `https://marketplace.fuuz.com`;
empty turns it off) for its published `factory-sim-*` listings and the latest version Fuuz approved for each, then read
that version's `sim.json` (PowerShell, the panel) or `sim.txt` (shell). An approved simulator replaces this release's
entry of the same id: its compose file comes from its own release, checked against the SHA-256 in `sim.json`, and the
bundles it names are the ones it is in. A listing whose approved version has no `sim.json` (a Fuuz package released
before the simulator moved) is skipped, and this release's entry stays. So **a new simulator, or a new version of one,
needs no suite release**: it is offered once Fuuz approves it.

`marketplace/moved.json` lists the simulators that release from their own repo. The suite release no longer writes
their listing files (`packages.mjs` skips them). Once a moved simulator's own release is approved, its source and its
entry here can go.

## Where the list of simulators comes from

The installers don't carry the list. At start they read the release's `catalog.json` (PowerShell) or `sims.txt` and
`bundles.txt` (shell), so a simulator added to a release shows up in the picker, `-List`, `-Sim <id>`, bundles and the
launch panel **without a new installer**: a customer's old `Install-Simulators.cmd` fetches the current `install.ps1`
anyway, and an old `install.sh` reads the new lists. The tables inside the installers are only a fallback for when the
release can't be reached.

Each simulator describes itself in `apps/<sim>/install/sim.json` (schema `sim.schema.json`):

```json
{ "id": "zpl-printer", "title": "ZPL label printer", "ui": 7126, "ports": [7126, 9126], "short": "ZPLPrinter",
  "needs": [], "bundles": ["bootcamp-301", "discrete"] }
```

`needs` is `["broker"]` for a simulator that publishes to the shared MQTT broker; `health` and `open` are the paths to
check and open for one without a Connect page. Bundles are named and described in `bundles.json`; which simulators are
in one is in each simulator's `bundles`, so adding a simulator to a bundle touches only that simulator. `build.mjs`
checks the descriptors (ids, titles, unique short names and ports) and writes `catalog.json`, `sims.txt` and
`bundles.txt` from them.

## The launch panel (`panel.compose.yml`, project `fuuz-sims-panel`)

The page of `../portal` (the development launch panel) in installed mode (`portal/panel.mjs`, `portal/manager.mjs`),
on `http://localhost:7990` (or the port picked at install, `-Port`). Every simulator of the release, live, with **Install**, **Update**, **Start**/**Stop**,
**Restart** and **Remove** per simulator, **Install** per bundle, and **Update all**.

- It reads `catalog.json` from `SIMS_RELEASE_BASE`, which the installer sets to the release it came from, every
  5 minutes and on **Check for updates**. A simulator whose image tag is older than the catalog's is shown as
  `0.3.0 → 0.3.1` with an **Update** button: the new compose is downloaded, the new image pulled, the container
  recreated (its settings volume stays) and the old image removed, exactly as the installer does. So a simulator the
  installer put there can be updated or removed in the panel, and the other way round.
- It drives Docker through `/var/run/docker.sock`, so it answers only requests for `localhost` / `127.0.0.1` (any other
  Host is refused, against DNS rebinding), takes writes only as JSON from its own origin, publishes on `127.0.0.1` only
  (`SIMS_BIND`), and touches only the release's simulators (`fuuz-sim-<id>`) and the shared broker.
  To open it to the network on purpose, set `SIMS_BIND=0.0.0.0` together with `PANEL_ALLOWED_HOSTS` (the names or
  addresses people open it by) and `PANEL_TOKEN` (installs, removals and updates then need the token; the page asks
  for it).
- It is the one web port the simulators need: every simulator's page is served there too, at
  `http://localhost:7990/probe/<its UI port>/` (the panel's **Open** links go there). The panel reaches the simulators over
  the `plant-floor` network at the address and container port `catalog.json` gives (`upstream`, written by `build.mjs`
  from each compose), not through their published ports, so it works on any engine while those are bound to `127.0.0.1`.
  The simulators it installs get the same `SIMS_BIND` as the panel.
- It can't replace itself while it runs: when the release has a newer panel it says so, and any run of the installer
  updates it (every run refreshes the panel).

## Files

| File | |
|---|---|
| `install.ps1`, `install.sh` | the installers; their simulator tables (`$Sims`, `SIMS`) are the fallback when the release's catalog can't be read, and list each simulator's id, title, UI port, host ports, the short name of its `Install-<short>.cmd`, what it needs (`broker`) and, for the two without a Connect page, its health and open paths |
| `from-dev.mjs` | `node install/from-dev.mjs [sim …]` writes `apps/<sim>/install/docker-compose.yml` from the app's development compose (images only, `fuuz-sim-<sim>`, the `FUUZ_*` Connect settings, brokers configured inline) and prints the table lines for both installers. The two hand-written ones are `enip-logix` and `bms-building`. |
| `build.mjs` | `node install/build.mjs` → `install/dist/`: both installers, `gateway.compose.yml`, `broker.compose.yml`, `<sim>.compose.yml` and `Install-<short>.cmd` per simulator, `Install-AllSimulators.cmd`, the public README and marketplace manifest, and each sim's Fuuz package from `packages/`. Checks the two tables agree, every compose joins the shared gateway and the gateway image stays `:latest`. `--images` lists what the release builds. `SIMS_RELEASE_REPO`, `SIMS_IMAGE_REGISTRY` and `SIMS_IMAGE_TAG` override where the files point (the release workflow sets them). |
| `packages/` | the Fuuz package exports the release ships (`<name>@<version>.fuuz`, built for `sims-gateway`) |
| `marketplace/` | `README.md` (the public repo's front page: what each simulator is and why to use it) and `fuuz.marketplace.json` (its Fuuz Marketplace manifest, listing id `factory-simulation-suite`, Edge). `build.mjs` checks every simulator is in the README's table; the release workflow commits both to the public repo before it creates the release Also `listing.json` + `images/` (the suite's whole listing page). `marketplace/packages.mjs` writes one listing per Fuuz package into `install/listings/` (README, manifest, listing, banner from `marketplace/banners/<sim>.png`); the release workflow publishes each to its own public repo `Fuuz-Deployment/factory-sim-<package>` with a plain `vX.Y.Z` tag per package version |
| `../gateway/install/docker-compose.yml` | the shared gateway stack |
| `../broker/install/docker-compose.yml` | the shared MQTT broker |

Installed to `%LOCALAPPDATA%\FuuzSims\<sim | gateway | broker>` (Windows) or `~/.fuuz-sims/…`; compose projects
`fuuz-sim-<sim>`, `fuuz-sims-gateway`, `fuuz-sims-broker`; Start menu shortcuts on Windows (Factory Simulation Suite).

## Adding a simulator

No installer or panel change: a simulator is in a release when it has `apps/<sim>/install/sim.json` and
`apps/<sim>/install/docker-compose.yml`.

1. Write `apps/<sim>/install/sim.json` (see above), with the bundles it belongs to.
2. If it keeps a database that grows (a historian, a time-series store), give that service the label
   `fuuz.sims.database-volumes: <volume>[,<volume>]` and a retention (a TTL) so it stays bounded; `-WipeData` and
   `-Status` find it by the label.
3. Add a row for it to the table in `marketplace/README.md` (what it is, why use it, its Fuuz package). If it has a Fuuz package, add a 1600 x 900 banner `marketplace/banners/<sim>.png` (at most 1 MB) and create its public repo `Fuuz-Deployment/factory-sim-<package>` (`node install/marketplace/packages.mjs --list` names it).
4. Write its install compose: add it to `META` in `from-dev.mjs` (title, short name, Fuuz package and dashboard screen)
   and run `node install/from-dev.mjs <sim>`, or write it by hand: image `${SIM_IMAGE:-ghcr.io/fuuz-deployment/plant-sim-<sim>:<tag>}`,
   project `fuuz-sim-<sim>`, the `FUUZ_GATEWAY_NAME: sims-gateway` settings, the external `plant-floor` network.
5. Bind the Fuuz package's devices to `sims-gateway`.
6. `node install/build.mjs` checks it all. Adding it to the installers' fallback tables is optional.

## Ports

Each simulator keeps the host ports of the development stack (PLAN.md § 5); `-List` and the tables in the installers
have them. The gateway uses 5990 and the console 4860; the broker 1883 and 9001; the launch panel 7990 (`-Port`).

## Network

Every port of every compose (simulators, broker, gateway, panel) is published as `${SIMS_BIND:-127.0.0.1}:<port>`: on
this computer only, by default. That is all a computer with the sims and the shared gateway needs:

- The gateway (`sims-gateway`, installed here) reaches every simulator over the Docker network `plant-floor`, at the
  fixed addresses and standard ports the Fuuz packages' devices name (Modbus 502, OPC UA 4840, EtherNet/IP 44818, S7
  102, MQTT 1883), with no host port involved.
- Browsers and tools on this computer (UaExpert, an MQTT client, Modbus Poll) use `localhost:<port>` as before, and every
  simulator's page is also on the panel's one port, `http://localhost:7990/probe/<ui port>/`.
- Other computers reach nothing. `-RemoteAccess` / `--remote-access` sets `SIMS_BIND=0.0.0.0` (remembered in
  `settings.env` next to the installs, and passed to the panel, which uses it for what it installs) and re-applies every
  installed project: a Fuuz gateway or client on another machine, an instructor's browser or a tailnet then reach the
  same ports on this computer's address. Set `PANEL_ALLOWED_HOSTS` and `PANEL_TOKEN` (and `CONSOLE_TOKEN`) for the
  panel and the gateway console then, and `SIM_API_TOKEN` for the simulators' control APIs.
  `-LocalOnly` / `--local-only` closes them again.
- Docker Engine inside WSL (not Docker Desktop): Windows' `localhost` still reaches the ports (WSL forwards them); other
  computers don't, even with remote access, unless Windows forwards them (`netsh interface portproxy`) or the WSL
  network is mirrored. The development portal's Tailscale sidecar (`../portal`) is the other way in.
- The installers write the settings to each project's `.env` too, so they hold when `docker compose` is started by hand
  from an install folder (or through sudo on Linux).
The console answers only to this computer's own names (localhost, an IP address, a private name such as `.local` or
`.ts.net`; `CONSOLE_ALLOWED_HOSTS` adds others). Set `CONSOLE_TOKEN` when you open it to the network: cutting the WAN
and changing the proxy then need the token, and the console page asks for it.

## Releasing

`.github/workflows/sims-installer-release.yml` publishes everything from a tag:

```
git tag sims-installer-v0.3.0 && git push origin sims-installer-v0.3.0
```

It builds one image per simulator (from the descriptors) plus the gateway console and the launch panel (`build.mjs --images`) for linux/amd64 and
linux/arm64, tags them `<version>`, `<major.minor>` and `latest`, runs `build.mjs` with the composes pinned to the
version, and creates release `v<version>` in the public repo with the files.

Before anything is published the workflow checks that the commit is on `main`, runs the `sims tests` workflow on it,
and refuses a version that is already published (a manual run with **replace** overwrites one on purpose). A version
`x.y.z-rc.N` is a pre-release: it gets its own image tag and a GitHub pre-release, `latest` (what the one-liners and
the panel read) stays on the last full release, and testers try it with
`-BaseUrl https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/download/v<version>`.

**Checksums.** `build.mjs` writes `SHA256SUMS` (every file of the release, for `sha256sum -c`) and puts the SHA-256
of each compose file in `catalog.json` (`files`). The installers check each compose file they download against
`SHA256SUMS`; the panel checks it against the catalog, and then checks what the file asks Docker for
(`portal/policy.mjs`: images of the release's registry, named volumes, ports; no host mounts, host namespaces,
capabilities or builds) before it pulls or starts anything. The checksums come from the same release as the files,
so they catch a damaged or partly replaced download, not a release that was replaced as a whole: that is what the
narrow release token and the policy check are for.

It needs the secret `SIMS_RELEASE_TOKEN`: a token that can create releases in the public repo
(`Fuuz-Deployment/factory-simulation-suite`; fine-grained, Contents read/write). With this repository in the Fuuz-Deployment
org, the workflow's own `GITHUB_TOKEN` pushes the images (the org must let Actions create packages). Run from
another owner, `SIMS_RELEASE_TOKEN` must also be a classic token with `write:packages` of a user
(`SIMS_REGISTRY_USER`, default `csFuuz`) who can create packages in Fuuz-Deployment. A new image package starts
private on ghcr.io: set it to Public once, in the package's settings
(`https://github.com/orgs/Fuuz-Deployment/packages/container/plant-sim-<name>/settings`).

**Where it's hosted.** The images are in the Fuuz-Deployment org (`ghcr.io/fuuz-deployment`); the installers and
release files in `Fuuz-Deployment/factory-simulation-suite` (public). To move, set the repository's Actions variables `SIMS_RELEASE_REPO`,
`SIMS_IMAGE_OWNER` and `SIMS_REGISTRY_USER`, and change the defaults in
`install.ps1`, `install.sh`, `from-dev.mjs` and the gateway compose so a local build agrees.

## Before customers can use it

- **The Fuuz packages ship with the release.** Put each sim's export in `install/packages/` as
  `<FUUZ_PACKAGE_NAME>@<FUUZ_PACKAGE_VERSION>.fuuz` (the name Fuuz gives the download). `build.mjs` then:
  - checks the file is that version and built for `sims-gateway`, with no other gateway id;
  - copies it into the release as `<name>-<version>.fuuz`, URL-safe;
  - points the compose's `FUUZ_PACKAGE_URL` at it, so the Connect page offers the download.

  A sim without its file still installs, just without the link, and the build lists those sims. The version comes from
  `fuuz/packages.json`, or the app's own `fuuz/config.json` (`machines.json` for MTConnect, `fuuz/labels/config.json`
  for Labels). Re-run `from-dev.mjs` after bumping one.
- **Which ones ship.** Every equipment simulator's package is in `install/packages`, exported from mesIsa95 for
  `sims-gateway` (see [../fuuz/README.md](../fuuz/README.md)): Torque 1.0.0, Coil Line 1.0.0, E-coat Line 1.0.0 and
  Omron 1.0.1 (2026-12-05), and on 2026-12-11 new versions of the 16 exported before the gateway rename (Food Plant,
  MES, FANUC Robot, MQTT Factory 1.3.2; Aerospace, Cheese, Distillery, Auto Assembly, Energy, Siemens S7 1.1.2;
  AMR Fleet 1.2.3; Building Management 1.0.1; AI Data Center, i3X Packaging 1.1.3; MTConnect CNCs 1.2.3; ControlLogix
  1.3.1). On 2026-12-12 every one got a patch version (Food Plant, MES, FANUC Robot, MQTT Factory 1.3.3; ControlLogix
  1.3.2; Aerospace, Cheese, Distillery, Auto Assembly, Energy, Siemens S7 1.1.3; AMR Fleet, MTConnect CNCs 1.2.4; AI
  Data Center, i3X Packaging 1.1.4; Building Management, Omron 1.0.2; Torque, Coil Line, E-coat Line 1.0.1) whose
  subscriptions a package flow creates, so packages that share a subscription type install side by side (see
  "Known issue: the installer rejects a second package" in [../fuuz/README.md](../fuuz/README.md)). Run a new export
  through `fuuz/subscriptions-via-flow.mjs` before putting it here. The build's gateway check ignores `description` text, where version notes still name the old gateways.
  SAP ECC, SAP S/4HANA and Labels have no package file yet. Don't ship `retarget-gateway.mjs` copies of older exports:
  they carry older copies of the shared dashboard flows, which would replace the newer ones in a tenant that installed
  a later package. `zpl-printer` points at the Plant Sim Labels package; learners still create the printer device
  themselves.
- **ghcr.io packages start private.** The release job stops before publishing until every image it names can be
  pulled without signing in: make each new package public, then run the job again.
- **Next to the dev stack.** The install composes join `plant-floor` at the fixed addresses the packages' devices use
  and publish the dev stack's host ports, so they can't run on a PC that runs the plant-sims stack.
- **Not yet tested:** the Docker-install branches on a clean Windows, macOS and Linux machine. Signed installers come
  later.
