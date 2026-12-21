# The suite's release: the shared gateway and broker, and the listings

The simulators run on the user's computer in the **fuuz-sim** app (Windows, macOS, Linux): a setup wizard to pick
simulators or a bundle, a dashboard to turn each one on and off, and an MCP server. The fuuz-sim installer (Factory
Simulation Suite) is not released yet. Each simulator is released from its own repo (`Fuuz-Deployment/factory-sim-<name>`)
and describes itself in its `install/sim.json` (schema: the SDK's `sim.schema.json`): its ports, the environment the app
starts it with, its bundles and its Fuuz package.

What this folder releases are the two shared services that stay in Docker next to the simulators, and the suite's
marketplace pages:

| Release file | |
|---|---|
| `gateway.compose.yml` | the shared Fuuz device gateway stack (`../gateway/install/docker-compose.yml`) |
| `broker.compose.yml` | the shared plant-floor MQTT broker (`../broker/install/docker-compose.yml`) |
| `README.md`, `fuuz.marketplace.json` | the public repo's front page and its Fuuz Marketplace manifest (`marketplace/`) |
| `SHA256SUMS` | every file above, for `sha256sum -c` / `shasum -a 256 -c` |

## Start the gateway and the broker

With both compose files in one folder, and Docker running (Docker Desktop on Windows and macOS, Docker Engine or Docker
Desktop on Linux):

```
docker network create --subnet 172.30.0.0/24 plant-floor
docker compose -p fuuz-sims-gateway -f gateway.compose.yml up -d
docker compose -p fuuz-sims-broker -f broker.compose.yml up -d
```

Then pair the gateway: open `http://localhost:5990`, sign in to Fuuz (email, password, domain), pick the tenant and keep
the suggested gateway user email (**Create/Log in user** creates that user). The ID is always `sims-gateway`, the
container's host name; one tenant per gateway (a second `sims-gateway` in a tenant takes over the first one's devices).
Nothing here signs in to Fuuz or holds a token: the password goes to the gateway's own sign-in only.

Update the gateway: `docker compose -p fuuz-sims-gateway -f gateway.compose.yml pull gateway`, then `up -d` again. The
Fuuz gateway image is `:latest`, never pinned. The pairing lives in the gateway-data volume: `down` keeps it, `down -v`
forgets it.

## The shared gateway (`gateway.compose.yml`, project `fuuz-sims-gateway`)

| Service | Address | Host port | |
|---|---|---|---|
| gateway | 172.30.0.240 (`sims-gateway`) | 5990 | the Fuuz device gateway; `autoUpdate` off (it can't update itself in a container) |
| console | in the gateway's namespace | 4860 (`/ui`) | Fuuz connection (direct or through the proxy), WAN cut / restore, store-and-forward queue ([../gateway/console](../gateway/console/README.md)) |
| proxy | 172.30.0.241 | | Caddy, only used in proxy mode: for a self-hosted or development Fuuz whose API is not at `api.<sign-in address>` |
| dns | 172.30.0.242 | | CoreDNS, the gateway's resolver: proxied names → the proxy, everything else → Docker |

The gateway reaches the simulators on this computer's own ports at `host.docker.internal` (`extra_hosts:
host-gateway`, so it also works with Docker Engine on Linux), so each Fuuz package's devices name the simulator's host
port, e.g. `host.docker.internal:5593` for the distillery's Modbus TCP. With Docker Engine inside WSL instead of Docker
Desktop, `host.docker.internal` is the WSL VM, not Windows: run fuuz-sim inside WSL there.

**The EtherNet/IP PLCs have fixed IP addresses of their own.** Fuuz's `ethernetIpPlc` driver takes only an `ip` and a
`slot`, with no host name and no port: it always dials `<ip>:44818`. So each PLC simulator listens on 44818 of its own
address on the computer, and its package's devices name that address:

| PLC | Simulator | Address | Fuuz devices |
|---|---|---|---|
| ControlLogix 1756-L83E | [factory-sim-controllogix-ethernet-ip](https://github.com/Fuuz-Deployment/factory-sim-controllogix-ethernet-ip) | 198.18.0.31:44818 | `simsLogixL83e`, `simsLogixL83eSlow` |
| CompactLogix 5069-L330ER | the same simulator | 198.18.0.32:44818 | none in the package |
| ControlLogix 1756-L85E (cheese plant) | [factory-sim-cheese-plant](https://github.com/Fuuz-Deployment/factory-sim-cheese-plant) | 198.18.0.92:44818 | `simsCheeseLogix` |

198.18.0.0/15 is the RFC 2544 benchmarking block: not routed and not used by home or office networks, and clear of
`plant-floor` (172.30.0.0/24). The addresses go on the computer's loopback interface; adding them needs administrator
rights once:

| OS | Add (administrator) | Remove | After a restart |
|---|---|---|---|
| Windows | `New-NetIPAddress -InterfaceAlias 'Loopback Pseudo-Interface 1' -IPAddress 198.18.0.31 -PrefixLength 32 -SkipAsSource $true` (PowerShell as administrator; again for .32 and .92) | `Remove-NetIPAddress -IPAddress 198.18.0.31 -Confirm:$false` | kept |
| macOS | `sudo ifconfig lo0 alias 198.18.0.31/32` (again for .32 and .92) | `sudo ifconfig lo0 -alias 198.18.0.31` | gone: add them again |
| Linux | `sudo ip addr add 198.18.0.31/32 dev lo` (again for .32 and .92) | `sudo ip addr del 198.18.0.31/32 dev lo` | gone: add them again |

From a container, a packet to 198.18.0.x leaves through the container's default route to the host, which owns the
address. Checked on Windows 11 with Docker Engine inside WSL (where `host.docker.internal` does not reach Windows): a
container on `plant-floor` reached 198.18.0.31, .32 and .92 on 44818 with the addresses on `Loopback Pseudo-Interface 1`.

The shared MQTT broker (`broker.compose.yml`, project `fuuz-sims-broker`, `mqtt-broker` at 172.30.0.51, ports 1883 and
9001) is for the simulators that publish MQTT (the MQTT factory, the AMR fleet and the auto assembly plant): they connect to
`mqtt://localhost:1883`, and the packages' MQTT devices reach the same broker from the gateway by its container name,
`mqtt-broker:1883`, on the `plant-floor` network.

**Watchdog.** Two Fuuz gateway drivers can stop for good: the Modbus TCP driver after its simulator restarts ("Modbus
client is disconnected" on every scan) and the TCP socket driver (torque) after a connection reset (nothing reaches
Fuuz while the device still answers). Only a gateway restart brings them back. The gateway's healthcheck
([../gateway/install/watchdog.sh](../gateway/install/watchdog.sh), embedded in the compose file) reads the drivers'
logs every 30 s and restarts the gateway after 5 minutes stuck; the pairing is kept. A second restart within 6 hours
waits 30 minutes, and each one after that waits twice as long (at most 4 hours), so a simulator that is really gone
cannot keep restarting it. While a driver is stuck, `docker ps` shows the gateway as unhealthy;
`docker inspect --format "{{json .State.Health}}" fuuz-sims-gateway-gateway-1` says which device, and every restart is
listed in `sims-watchdog.log` in the gateway's data volume. Set `SIMS_WATCHDOG=report` (reports, never restarts) or
`off` before starting the stack to change it.

## Network

Every port of both compose files is published as `${SIMS_BIND:-127.0.0.1}:<port>`: on this computer only, by default.
`SIMS_BIND=0.0.0.0` opens them to other computers; set `CONSOLE_TOKEN` (and `CONSOLE_ALLOWED_HOSTS`) for the gateway
console then. The console answers only to this computer's own names (localhost, an IP address, a private name such as
`.local` or `.ts.net`; `CONSOLE_ALLOWED_HOSTS` adds others). With `CONSOLE_TOKEN` set, cutting the WAN and changing the
proxy need the token, and the console page asks for it.

The `plant-floor` network (172.30.0.0/24) now holds only these two stacks: the gateway at .240–.242 and the broker at
.51. The WAN cut keeps private ranges open, so the gateway still reaches the simulators on the host while the cloud link
is cut.

## Files

| File | |
|---|---|
| `build.mjs` | `node install/build.mjs` → `install/dist/`: `gateway.compose.yml`, `broker.compose.yml`, the public README and marketplace manifest, `SHA256SUMS`. Checks every simulator (`../sources.json`) and bundle is in the README's tables and that the gateway image stays `:latest`. `--images` lists what the release builds (the gateway console). `SIMS_RELEASE_REPO`, `SIMS_IMAGE_REGISTRY` and `SIMS_IMAGE_TAG` override where the files point (the release workflow sets them). |
| `bundles.json` | the bundles the fuuz-sim setup wizard offers (titles and descriptions); each simulator's `sim.json` names the bundles it is in |
| `packages/` | the simulators' Fuuz package exports (`<name>@<version>.fuuz`, built for `sims-gateway`): `marketplace/packages.mjs` publishes each to its own `factory-pkg-<slug>` listing repo (Part 2) |
| `marketplace/` | `README.md` (the public repo's front page: what each simulator is and why to use it) and `fuuz.marketplace.json` (its Fuuz Marketplace manifest, listing id `factory-simulation-suite`, Edge); the release workflow commits both to the public repo before it creates the release. Also `listing.json` + `images/` (the suite's whole listing page). `marketplace/packages.mjs` writes one listing per Fuuz package into `install/listings/` (README, manifest, listing, banner from `marketplace/banners/<sim>.png`); the release workflow publishes each to its own public repo `Fuuz-Deployment/factory-pkg-<package>` with a plain `vX.Y.Z` tag per package version |

## Adding a simulator

Start a repo `Fuuz-Deployment/factory-sim-<name>` from the SDK's template (`factory-sim-sdk`), release it (`vX.Y.Z`),
list it on the Fuuz Marketplace (the listing id is the repo name) and approve the version. Then, here:

1. Add it to `../sources.json` (repo, tag, title, short).
2. Add a row for it to the table in `marketplace/README.md`.
3. If it has a Fuuz package, add it to `marketplace/packages.json` with its export in `packages/` and a 1600 x 900
   banner `marketplace/banners/<sim>.png`, and create its public repo `Fuuz-Deployment/factory-pkg-<slug>`.

## Releasing

`.github/workflows/sims-installer-release.yml` publishes everything from a tag (the tag keeps its old name):

```
git tag sims-installer-v1.0.0 && git push origin sims-installer-v1.0.0
```

It builds the gateway console image (`build.mjs --images`) for linux/amd64 and linux/arm64, tags it `<version>`,
`<major.minor>` and `latest`, runs `build.mjs` with the gateway compose pinned to that version, and creates release
`v<version>` in the public repo with the files. It also commits the public repo's README, manifest and listing, and
publishes each Fuuz package's listing repo.

Before anything is published the workflow checks that the commit is on `main`, runs the `sims tests` workflow on it,
and refuses a version that is already published (a manual run with **replace** overwrites one on purpose). A version
`x.y.z-rc.N` is a pre-release: it gets its own image tag and a GitHub pre-release, and `latest` stays on the last full
release.

It needs the secret `SIMS_RELEASE_TOKEN`: a token that can create releases in the public repo
(`Fuuz-Deployment/factory-simulation-suite`; fine-grained, Contents read/write). With this repository in the
Fuuz-Deployment org, the workflow's own `GITHUB_TOKEN` pushes the image (the org must let Actions create packages). Run
from another owner, `SIMS_RELEASE_TOKEN` must also be a classic token with `write:packages` of a user
(`SIMS_REGISTRY_USER`, default `csFuuz`) who can create packages in Fuuz-Deployment. A new image package starts private
on ghcr.io: set it to Public once, in the package's settings. The release job stops before publishing until every image
the compose files name can be pulled without signing in.

**Where it's hosted.** The image is in the Fuuz-Deployment org (`ghcr.io/fuuz-deployment/plant-sim-gateway-console`);
the release files in `Fuuz-Deployment/factory-simulation-suite` (public). To move, set the repository's Actions
variables `SIMS_RELEASE_REPO`, `SIMS_IMAGE_OWNER` and `SIMS_REGISTRY_USER`, and change the defaults in `build.mjs` and
the gateway compose so a local build agrees.

## The Fuuz packages

Put each simulator's export in `install/packages/` as `<name>@<version>.fuuz` (the name Fuuz gives the download, built
for `sims-gateway`); `marketplace/packages.mjs` publishes the highest version of each to its `factory-pkg-<slug>` repo
when the suite releases. Run a new export through `fuuz/subscriptions-via-flow.mjs` before putting it here (see "Known
issue: the installer rejects a second package" in [../fuuz/README.md](../fuuz/README.md)). Their devices must reach the
simulators at `host.docker.internal:<host port>` (the EtherNet/IP PLCs at their own fixed addresses, above), and the
files here are the same packages the simulators' own repos ship at the root: Food Plant 1.3.5; MES, FANUC Robot, MQTT
Factory 1.3.4; ControlLogix 1.3.3; Aerospace, Cheese, Distillery, Auto Assembly, Energy, Siemens S7 1.1.4; AMR Fleet,
MTConnect CNCs 1.2.5; AI Data Center, i3X Packaging 1.1.5; Building Management, Omron 1.0.3; Torque, Coil Line, E-coat
Line 1.0.2; Historian 0.2.0 (from factory-pkg-historian). The ones with device subscriptions create them with their
package flow. SAP ECC, SAP S/4HANA and Labels have no package file yet.
Don't ship `retarget-gateway.mjs` copies of older exports: they carry older copies of the shared dashboard flows, which
would replace the newer ones in a tenant that installed a later package.
