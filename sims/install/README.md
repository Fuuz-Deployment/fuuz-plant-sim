# Installing the simulators on a customer's computer

Every simulator runs in Docker, and they all share **one Fuuz device gateway** (`sims-gateway`). The installer checks
the computer, installs Docker if needed, starts the shared gateway the first time (and the shared MQTT broker for the
simulators that publish to it), starts the simulator, then opens its **Connect to Fuuz** page, which walks the customer
through pairing the gateway, installing the Fuuz package and opening the dashboard. Pair the gateway once; every
simulator installed after that is read through it.

## What the customer does

| | Windows 10 / 11 | macOS | Linux |
|---|---|---|---|
| Easiest | double-click `Install-<simulator>.cmd` (e.g. `Install-ControlLogix.cmd`), or `Install-AllSimulators.cmd` for every one | paste the one-liner in Terminal | paste the one-liner |
| One-liner | `& ([scriptblock]::Create((irm <base>/install.ps1))) -Sim enip-logix` (PowerShell) | `curl -fsSL <base>/install.sh \| bash -s -- enip-logix` | same as macOS |

Then the browser opens `http://localhost:<ui port>/#connect`:

1. **Simulator running** (checked live)
2. **Gateway running** (checked live: the simulator calls `sims-gateway` on the plant-floor network)
3. **Pair the gateway**: open `http://localhost:5990`, sign in to Fuuz, name it exactly `sims-gateway` (copy button).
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
| `-Status` | `--status` | what is installed and running, and the images on disk |
| `-List` | `--list` | the simulators |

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

## Docker

| Found | Does |
|---|---|
| A running Docker engine (Docker Desktop, OrbStack, Colima, Rancher Desktop, Podman with the Docker API, Docker Engine) | uses it |
| Docker Desktop installed, not running | starts it and waits |
| Nothing, Windows | asks, shows the Docker Desktop license terms (free under 250 employees and USD 10M revenue), checks virtualization, installs WSL 2 if missing (one restart; the installer resumes after sign-in via RunOnce), installs Docker Desktop silently (`--accept-license --backend=wsl-2`), starts it |
| Nothing, macOS | asks, shows the license terms, downloads the right `Docker.dmg` (Apple silicon / Intel), installs with `install --accept-license`, starts it |
| Nothing, Linux | asks, installs Docker Engine with Docker's script (get.docker.com; free, no Desktop license), adds the user to the `docker` group |

Also checked: 64-bit Windows 10 2004+, 8 GB memory (warning), 10 GB free disk, Linux-containers mode, Compose v2,
and every host port the simulator, gateway or broker publishes (unless it is already that project running).

## Files

| File | |
|---|---|
| `install.ps1`, `install.sh` | the installers; the simulator tables (`$Sims`, `SIMS`) list each simulator's id, title, UI port, host ports, the short name of its `Install-<short>.cmd`, what it needs (`broker`) and, for the two without a Connect page, its health and open paths |
| `from-dev.mjs` | `node install/from-dev.mjs [sim …]` writes `apps/<sim>/install/docker-compose.yml` from the app's development compose (images only, `fuuz-sim-<sim>`, the `FUUZ_*` Connect settings, brokers configured inline) and prints the table lines for both installers. The two hand-written ones are `enip-logix` and `bms-building`. |
| `build.mjs` | `node install/build.mjs` → `install/dist/`: both installers, `gateway.compose.yml`, `broker.compose.yml`, `<sim>.compose.yml` and `Install-<short>.cmd` per simulator, `Install-AllSimulators.cmd`, the public README and marketplace manifest, and each sim's Fuuz package from `packages/`. Checks the two tables agree, every compose joins the shared gateway and the gateway image stays `:latest`. `--images` lists what the release builds. `SIMS_RELEASE_REPO`, `SIMS_IMAGE_REGISTRY` and `SIMS_IMAGE_TAG` override where the files point (the release workflow sets them). |
| `packages/` | the Fuuz package exports the release ships (`<name>@<version>.fuuz`, built for `sims-gateway`) |
| `marketplace/` | `README.md` (the public repo's front page: what each simulator is and why to use it) and `fuuz.marketplace.json` (its Fuuz Marketplace manifest, listing id `plant-simulators`, Edge). `build.mjs` checks every simulator is in the README's table; the release workflow commits both to the public repo before it creates the release |
| `../gateway/install/docker-compose.yml` | the shared gateway stack |
| `../broker/install/docker-compose.yml` | the shared MQTT broker |

Installed to `%LOCALAPPDATA%\FuuzSims\<sim | gateway | broker>` (Windows) or `~/.fuuz-sims/…`; compose projects
`fuuz-sim-<sim>`, `fuuz-sims-gateway`, `fuuz-sims-broker`; Start menu shortcuts on Windows (Fuuz Simulators).

## Adding a simulator

1. If it keeps a database that grows (a historian, a time-series store), give that service the label
   `fuuz.sims.database-volumes: <volume>[,<volume>]` and a retention (a TTL) so it stays bounded; `-WipeData` and
   `-Status` find it by the label.
2. Add a row for it to the table in `marketplace/README.md` (what it is, why use it, its Fuuz package).
3. Add it to `META` in `from-dev.mjs` (title, short name, Fuuz package and dashboard screen) and run
   `node install/from-dev.mjs <sim>`; review the compose it writes.
4. Paste the printed lines into `$Sims` in `install.ps1` and `SIMS` in `install.sh`.
5. Bind the Fuuz package's devices to `sims-gateway`.

## Ports

Each simulator keeps the host ports of the development stack (PLAN.md § 5); `-List` and the tables in the installers
have them. The gateway uses 5990 and the console 4860; the broker 1883 and 9001. The gateway UI and the console answer on this computer only
(`127.0.0.1`); set `SIMS_BIND=0.0.0.0` in the gateway's environment to reach them from another machine.

## Releasing

`.github/workflows/sims-installer-release.yml` publishes everything from a tag:

```
git tag sims-installer-v0.3.0 && git push origin sims-installer-v0.3.0
```

It builds one image per simulator in `$Sims` plus the gateway console (`build.mjs --images`) for linux/amd64 and
linux/arm64, tags them `<version>`, `<major.minor>` and `latest`, runs `build.mjs` with the composes pinned to the
version, and creates release `v<version>` in the public repo with the files.

It needs the secret `SIMS_RELEASE_TOKEN`: a classic token with `write:packages` and `repo` that belongs to the image
owner. A new image package starts private on ghcr.io: set it to Public once, in the package's settings.

**Where it's hosted.** The installers and images are on the csFuuz account (`csFuuz/fuuz-simulators`, `ghcr.io/csfuuz`).
To move, set the repository's Actions variables `SIMS_RELEASE_REPO` and `SIMS_IMAGE_OWNER`, and change the defaults in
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
- **Which ones ship.** Torque 1.0.0, Coil Line 1.0.0, E-coat Line 1.0.0 and Omron 1.0.1 are in `install/packages`.
  These are exported from mesIsa95 for `sims-gateway`; see [../fuuz/README.md](../fuuz/README.md).

  The others still need new exports for `sims-gateway`, from mesIsa95, each at a new version: customers of 0.2.0
  already imported the current ones, bound to the old gateways. Don't ship the `retarget-gateway.mjs` copies of older
  exports. They carry older copies of the shared dashboard flows, which would replace the newer ones in a tenant that
  installed a later package. `zpl-printer` points at the Plant Sim Labels package; learners still create the printer
  device themselves.
- **ghcr.io packages start private.** The release job stops before publishing until every image it names can be
  pulled without signing in: make each new package public, then run the job again.
- **Next to the dev stack.** The install composes join `plant-floor` at the fixed addresses the packages' devices use
  and publish the dev stack's host ports, so they can't run on a PC that runs the plant-sims stack.
- **Not yet tested:** the Docker-install branches on a clean Windows, macOS and Linux machine. Signed installers come
  later.
