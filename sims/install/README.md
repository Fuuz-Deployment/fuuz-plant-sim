# Installing a simulator on a customer's computer

One simulator, one Fuuz device gateway, both in Docker. The installer checks the computer, installs Docker if needed,
starts the simulator and its gateway, then opens the simulator's **Connect to Fuuz** page, which walks the customer
through pairing the gateway, installing the Fuuz package and opening the dashboard.

## What the customer does

| | Windows 10 / 11 | macOS | Linux |
|---|---|---|---|
| Easiest | double-click `Install-<simulator>.cmd` (e.g. `Install-ControlLogix.cmd`) | paste the one-liner in Terminal | paste the one-liner |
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
| Nothing, Windows | asks, shows the Docker Desktop license terms (free under 250 employees and USD 10M revenue), checks virtualization, installs WSL 2 if missing (one restart; the installer resumes after sign-in via RunOnce), installs Docker Desktop silently (`--accept-license --backend=wsl-2`), starts it |
| Nothing, macOS | asks, shows the license terms, downloads the right `Docker.dmg` (Apple silicon / Intel), installs with `install --accept-license`, starts it |
| Nothing, Linux | asks, installs Docker Engine with Docker's script (get.docker.com; free, no Desktop license), adds the user to the `docker` group |

Also checked: 64-bit Windows 10 2004+, 8 GB memory (warning), 10 GB free disk, Linux-containers mode, Compose v2,
and every host port the simulator publishes (unless it is already this simulator running, i.e. an update).

## Files

| File | |
|---|---|
| `install.ps1` | Windows installer; `-Uninstall [-RemoveData]`, `-List`, `-Yes`, `-NoBrowser`, `-ComposeFile` (test with a local compose) |
| `install.sh` | macOS / Linux installer; same options as `--uninstall`, `--remove-data`, `--list`, `--yes`, `--no-browser`, `--compose-file` |
| `build.mjs` | `node install/build.mjs` → `install/dist/`: both installers, `<sim>.compose.yml` per simulator, `Install-<short>.cmd` per simulator. Checks the two simulator tables agree. `SIMS_RELEASE_REPO`, `SIMS_IMAGE_REGISTRY` and `SIMS_IMAGE_TAG` override where the files point (the release workflow sets them). |
| `../apps/<sim>/install/docker-compose.yml` | the customer compose: images only, the gateway with a fixed name and its own port, `FUUZ_*` env for the Connect page |

Installed to `%LOCALAPPDATA%\FuuzSims\<sim>` (Windows) or `~/.fuuz-sims/<sim>`; compose project `fuuz-sim-<sim>`; a Start
menu shortcut on Windows. Settings and the gateway pairing live in Docker volumes: uninstall keeps them unless
`-RemoveData`.

## Adding a simulator

1. `apps/<sim>/install/docker-compose.yml`: copy the Logix one. Images only, fixed plant-floor IPs the package's
   devices use, a gateway named `sims-<x>-gateway` on its own port (59xx; container port = host port), `FUUZ_*` env
   on the simulator service.
2. Add the simulator to `$Sims` in `install.ps1` (id, title, UI port, every host port, and the short name for its
   `Install-<short>.cmd`) and to `SIMS` in `install.sh` (the same id, title and ports).
3. Bind the Fuuz package's devices to that gateway name and recut it.

## Ports

| Simulator | UI | Protocol | Gateway |
|---|---|---|---|
| enip-logix | 7031, 7032 | 44818, 44819 | 5931 |
| bms-building | 7111 | 5611 (Modbus TCP), 4911 (OPC UA) | 5911 |

Gateways use 59xx because a developer box runs the main gateway on 5700–5750.

## Releasing

`.github/workflows/sims-installer-release.yml` publishes everything from a tag:

```
git tag sims-installer-v0.2.0 && git push origin sims-installer-v0.2.0
```

It builds one image per simulator in `$Sims` for linux/amd64 and linux/arm64 (Apple-silicon Macs run the simulator
natively; the Fuuz gateway image is amd64 only, so Docker emulates that one), tags it `0.2.0`, `0.2` and `latest`,
runs `build.mjs` with the composes pinned to `0.2.0`, and creates release `v0.2.0` in the public repo with the files.

It needs the secret `SIMS_RELEASE_TOKEN`: a classic token with `write:packages` and `repo` that belongs to the image
owner. A simulator's first image package starts private on ghcr.io: set it to Public once, in the package's settings.

**Where it's hosted.** For now everything is on the csFuuz account (`csFuuz/fuuz-simulators`, `ghcr.io/csfuuz`).
To move to Fuuz-Marketplace, set the repository's Actions variables `SIMS_RELEASE_REPO` and `SIMS_IMAGE_OWNER`, and
change the defaults in `install.ps1`, `install.sh` and each app's install compose so a local build agrees.

## Before customers can use it

- **Public images.** The compose pulls `ghcr.io/csfuuz/plant-sim-enip-logix:0.1.0` and the
  gateway from `public.ecr.aws/fuuz/build/native-app-device-gateway-server:latest` (public, UI checked; never pinned to a version, so the sims track the current gateway).
- **The Fuuz package download.** The Connect page's package step has no download link yet (`FUUZ_PACKAGE_URL` is
  empty): add the `.fuuz` export to the release and set it in the app's install compose.
- **Next to the dev stack.** The install compose joins `plant-floor` at the fixed addresses the package's devices use,
  and publishes the dev stack's host ports, so it can't run on a PC that runs the plant-sims stack. Running it
  alongside would need the package's devices to use host names instead of addresses.
- **The package.** The Logix package must bind its devices to `sims-logix-gateway` (today: `plant-sim-gateway`) and
  carry the native dashboard (`/simsLogix/plantSimControlLogixNative`); planned as 1.3.0.
- **Not yet tested:** the Docker-install branches on a clean Windows, macOS and Linux machine (this was tested on a PC
  that already had Docker, and in a Linux container against it). Signed installers come later.
