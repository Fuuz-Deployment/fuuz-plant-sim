# Installing a simulator on a customer's computer

One simulator, one Fuuz device gateway, both in Docker. The installer checks the computer, installs Docker if needed,
starts the simulator and its gateway, then opens the simulator's **Connect to Fuuz** page, which walks the customer
through pairing the gateway, installing the Fuuz package and opening the dashboard.

## What the customer does

| | Windows 10 / 11 | macOS | Linux |
|---|---|---|---|
| Easiest | double-click `Install <simulator>.cmd` | paste the one-liner in Terminal | paste the one-liner |
| One-liner | `& ([scriptblock]::Create((irm <base>/install.ps1))) -Sim enip-logix` (PowerShell) | `curl -fsSL <base>/install.sh \| bash -s -- enip-logix` | same as macOS |

Then the browser opens `http://localhost:<ui port>/#connect`:

1. **Simulator running** (checked live)
2. **Gateway running** (checked live: the simulator calls the gateway's UI over the compose network)
3. **Pair the gateway**: open its UI, sign in to Fuuz, name it exactly `sims-<x>-gateway` (copy button)
4. **Install the Fuuz package** (download link, or the Marketplace listing)
5. **Give yourself the Plant Simulators role**
6. **See it live** (checked live: the gateway shows up as a client of the simulator), plus a link to the dashboard

Steps 3–5 are ticked by the customer and remembered in the browser; 3 and 4 tick themselves once the gateway reads the
simulator. The customer types their Fuuz address once, which builds the dashboard link. Nothing here signs in to Fuuz
or holds a token: the password goes to the gateway's own sign-in only.

## Docker

| Found | Does |
|---|---|
| A running Docker engine (Docker Desktop, OrbStack, Colima, Rancher Desktop, Podman with the Docker API, Docker Engine) | uses it |
| Docker Desktop installed, not running | starts it and waits |
| Nothing, Windows | asks, shows the Docker Desktop licence terms (free under 250 employees and USD 10M revenue), checks virtualization, installs WSL 2 if missing (one restart; the installer resumes after sign-in via RunOnce), installs Docker Desktop silently (`--accept-license --backend=wsl-2`), starts it |
| Nothing, macOS | asks, shows the licence terms, downloads the right `Docker.dmg` (Apple silicon / Intel), installs with `install --accept-license`, starts it |
| Nothing, Linux | asks, installs Docker Engine with Docker's script (get.docker.com; free, no Desktop licence), adds the user to the `docker` group |

Also checked: 64-bit Windows 10 2004+, 8 GB memory (warning), 10 GB free disk, Linux-containers mode, Compose v2,
and every host port the simulator publishes (unless it is already this simulator running, i.e. an update).

## Files

| File | |
|---|---|
| `install.ps1` | Windows installer; `-Uninstall [-RemoveData]`, `-List`, `-Yes`, `-NoBrowser`, `-ComposeFile` (test with a local compose) |
| `install.sh` | macOS / Linux installer; same options as `--uninstall`, `--remove-data`, `--list`, `--yes`, `--no-browser`, `--compose-file` |
| `build.mjs` | `node install/build.mjs` → `install/dist/`: both installers, `<sim>.compose.yml` per simulator, `Install <title>.cmd` per simulator. Checks the two simulator tables agree. |
| `../apps/<sim>/install/docker-compose.yml` | the customer compose: images only, the gateway with a fixed name and its own port, `FUUZ_*` env for the Connect page |

Installed to `%LOCALAPPDATA%\FuuzSims\<sim>` (Windows) or `~/.fuuz-sims/<sim>`; compose project `fuuz-sim-<sim>`; a Start
menu shortcut on Windows. Settings and the gateway pairing live in Docker volumes: uninstall keeps them unless
`-RemoveData`.

## Adding a simulator

1. `apps/<sim>/install/docker-compose.yml`: copy the Logix one. Images only, fixed plant-floor IPs the package's
   devices use, a gateway named `sims-<x>-gateway` on its own port (59xx; container port = host port), `FUUZ_*` env
   on the simulator service.
2. Add the simulator to `$Sims` in `install.ps1` and `SIMS` in `install.sh` (id, title, UI port, every host port).
3. Bind the Fuuz package's devices to that gateway name and recut it.

## Ports

| Simulator | UI | Protocol | Gateway |
|---|---|---|---|
| enip-logix | 7031, 7032 | 44818, 44819 | 5931 |

Gateways use 59xx because a developer box runs the main gateway on 5700–5750.

## Before customers can use it

- **Where it's hosted.** For now everything is on the csFuuz account, not Fuuz-Marketplace: the image is
  `ghcr.io/csfuuz/plant-sim-enip-logix:0.1.0` and the release is `csFuuz/fuuz-simulators`. Moving to Fuuz-Marketplace
  means changing those two names here, in `install.ps1`, `install.sh`, `build.mjs` and the app's install compose.
- **Public images.** The compose pulls `ghcr.io/csfuuz/plant-sim-enip-logix:0.1.0` and the
  gateway from `public.ecr.aws/fuuz/build/native-app-device-gateway-server:2026.11.0.1016` (public, UI checked).
- **Public download location.** The installers default to
  `https://github.com/csFuuz/fuuz-simulators/releases/latest/download/`. Upload
  `install/dist/*` as release assets, and the `.fuuz` package for the Marketplace listing.
- **The package.** The Logix package must bind its devices to `sims-logix-gateway` (today: `plant-sim-gateway`) and
  carry the native dashboard (`/simsLogix/plantSimControlLogixNative`); planned as 1.3.0.
- **Not yet tested:** the Docker-install branches on a clean Windows, macOS and Linux machine (this was tested on a PC
  that already had Docker, and in a Linux container against it). Signed installers come later.
