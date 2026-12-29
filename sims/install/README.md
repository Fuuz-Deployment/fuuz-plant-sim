# The suite's release: every simulator, the fuuz-sim app, the shared gateway and broker, and the listings

The simulators run on the user's computer in the **fuuz-sim** app, Fuuz Kōjō (Windows, macOS, Linux): a dashboard to
install simulators and turn each one on and off, and an MCP server. One release carries all of it: every
simulator in `../apps/<id>`, built here (the `Fuuz-Deployment/factory-sim-*` repos each one used to be released from
are retired), the app for each OS, and the two shared services that run in Docker. Each simulator describes itself in
its `install/sim.json` (schema: the SDK's `sim.schema.json`): its ports, the environment the app starts it with, its
bundles and its Fuuz package.

| Release file | |
|---|---|
| `sim-<id>-<version>.tar.gz` | one simulator, ready to run (`build-sims.mjs`, below): one folder `<id>/` with `install/sim.json`, `install/release.json`, `package.json` (`start` = `node dist/….js`), `dist/` (compiled JavaScript), its runtime files (presets, data, …), the `LICENSE` and its production `node_modules` (each with its own licence file; the config UI is a bundle, so its package has `THIRD_PARTY_NOTICES.txt`). One archive for every OS (native code only as prebuilds for every OS, below). `<version>` is the app's `package.json` version |
| `sims.json` | the listing the app installs from: every simulator's id, title, version, ports, env, Fuuz package, start file, archive, URL, size and SHA-256 |
| `sims.json.sig` | the signature over `sims.json` (`sign-listing.mjs`, below): the app installs nothing from Fuuz's release without it |
| `fuuz-sim-win-x64.exe`, `fuuz-sim-darwin-arm64`, `fuuz-sim-darwin-x64`, `fuuz-sim-linux-x64`, `fuuz-sim-linux-arm64` | the fuuz-sim app (Fuuz Kōjō), from `../../binary` (`binary/build.mjs`) |
| `gateway.compose.yml` | the shared Fuuz device gateway stack (`../gateway/install/docker-compose.yml`) |
| `broker.compose.yml` | the shared plant-floor MQTT broker (`../broker/install/docker-compose.yml`) |
| `kojo.compose.yml` | all of it in Docker: Fuuz Kōjō, the gateway and the broker (below) |
| `README.md`, `fuuz.marketplace.json` | the public repo's front page and its Fuuz Marketplace manifest (`marketplace/`) |
| `SHA256SUMS` | every file above, for `sha256sum -c` / `shasum -a 256 -c` |
| `SHA256SUMS.sig` | the signature over `SHA256SUMS`, with the same key; the public README ("Check a download") has the commands that check it |

## The simulators in the release

`node install/build-sims.mjs` (from `sims/`, after `npm ci`; `npm run build:sims`) builds every simulator of
`../sources.json` into `install/dist`:

1. checks each `install/sim.json` and the Fuuz package it names, with the rules fuuz-sim-build used in each repo
   (`../core/tools/sim-descriptor.mjs`);
2. compiles `core/src` and every `apps/<id>/src` with `tsc -p tsconfig.build.json` (the checkout's own settings, plus
   emit): `src/x.ts` becomes `dist/x.js` at the same depth, so every `import.meta.url` path (`../package.json`,
   `presets/`, `../proto`, the SDK's `../../ui/dist`) still holds, and relative `./x.ts` imports become `./x.js`;
3. writes each release folder: the app's runtime files, `dist/`, `install/sim.json`, `install/release.json` and a
   release `package.json` (`start`/`main` → `dist`, workspace dependencies at their versions, no dev dependencies);
4. copies its production dependencies from the workspace's `node_modules` (the versions `package-lock.json` installed),
   placed as npm would so that every package finds the same instance it finds in the workspace (checked). Workspace
   packages go in as their builds: `@fuuz-sims/sdk`, `@fuuz-sims/ui` (the config UI build, next to the SDK) and any
   app another app imports (`enip-cheese` → `@fuuz-sims/enip-logix`). Their release `package.json` maps
   `"./src/*.ts": "./dist/*.js"`, so a deep import such as `@fuuz-sims/enip-logix/src/server/index.ts` loads the
   JavaScript; the checkout's `package.json` files are not changed. Dependencies' own `*.ts`, `*.d.ts` and `*.map`
   are left out (Node never loads them);
5. refuses native code (`binding.gyp`, `*.node`, install scripts, OS- or CPU-specific packages) unless the package
   carries Node-API prebuilds for every OS and CPU the app is built for (win32-x64, darwin-x64, darwin-arm64, linux-x64,
   linux-arm64), which node-gyp-build loads with no install step: today only `@serialport/bindings-cpp`, which
   `modbus-serial` (the distillery and the FANUC robot) pulls in. It also refuses any TypeScript left in `dist/`. It then packs `sim-<id>-<version>.tar.gz` (`sims-archive.mjs`: ustar + gzip, files and folders only, read by
   `tar -xzf` everywhere and by its `extractTarGz`) and `sims.json`.

`--only <id,...>` builds some, `--folders <dir>` keeps the unpacked folders (`node tools/sims-e2e.mjs --built <dir>`
runs its end-to-end reads against them), `--suite-version` fills in the release URLs. `npm run test:release` builds
them all and starts four from their archives in a folder outside the repo with plain `node`.

**How the fuuz-sim app installs one.** Read `sims.json` (`https://github.com/<repo>/releases/latest/download/sims.json`,
or `/releases/download/v<suite>/sims.json`), check it against `sims.json.sig` (Fuuz's own release only), download the entry's `url`, check its `sha256`, unpack it into
`<home>/sims/` (it holds one folder, `<folder>` = the id; unpack to a temporary folder next to it and rename, replacing
the old one on an upgrade) and start it as today: `fuuz-sim <start[0]>` in the folder with `env`, `UI_PORT` and
`STATE_FILE` (its data stays in `<home>/sim-data/<id>`, so an upgrade or a reinstall keeps it). `install/release.json`
says which release a folder came from; removing a simulator is deleting its folder.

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

## Everything in Docker (`kojo.compose.yml`)

`docker compose -f kojo.compose.yml up -d` starts Fuuz Kōjō, the gateway stack and the broker from one file, instead of the
app and the two files above. `kojo-compose.mjs` makes it from those two files, and its header says what differs. The image
([../kojo/Dockerfile](../kojo/Dockerfile)) is the release's Linux executable on Debian; the app installs the simulators into
its volume as it does anywhere else.

**Memory.** Kōjō, the gateway and the broker take about 1.5 GB, each simulator about 130 MB more (the historian 750 MB). The
gateway uses about 0.9 GB with every simulator on; at `GATEWAY_MEM_LIMIT` (default `2g`) Docker ends it and starts it again,
pairing kept. **Logs:** each service keeps at most 30 MB.

**Updating from 1.0.5.** `down`, the new file in the old one's place, `pull`, `up -d`: the project, volumes, addresses and
the gateway's host name are the same, so the pairing and the simulators stay. Two things to know: `SIMS_BIND` no longer opens
the gateway and its console (`GATEWAY_BIND`, below), and the simulators keep their versions until **Update all** in Kōjō.

## The shared gateway (`gateway.compose.yml`, project `fuuz-sims-gateway`)

| Service | Address | Host port | |
|---|---|---|---|
| gateway | 172.30.0.240 (`sims-gateway`) | 5990 | the Fuuz device gateway; `autoUpdate` off (it can't update itself in a container) |
| console | in the gateway's namespace | 4860 (`/ui`) | Fuuz connection (direct or through the proxy), WAN cut / restore, store-and-forward queue ([../gateway/console](../gateway/console/README.md)) |
| proxy | 172.30.0.241 | | Caddy, only used in proxy mode: for a self-hosted or development Fuuz whose API is not at `api.<sign-in address>` |
| dns | 172.30.0.242 | | CoreDNS, the gateway's resolver: proxied names → the proxy, everything else → Docker |

The gateway reaches the simulators on this computer's own ports at `host.docker.internal` (`extra_hosts:
host-gateway`, so it also works with Docker Engine on Linux), so each Fuuz package's devices name the simulator's host
port, e.g. `host.docker.internal:5593` for the distillery's Modbus TCP. `SIMS_HOST` replaces
`host-gateway` for simulators on another computer, or on Windows when the Docker Engine is inside WSL.

**The EtherNet/IP PLCs have fixed IP addresses of their own.** Fuuz's `ethernetIpPlc` driver takes only an `ip` and a
`slot`, with no host name and no port: it always dials `<ip>:44818`. So each PLC simulator listens on 44818 of its own
address on the computer, and its package's devices name that address:

| PLC | Simulator | Address | Fuuz devices |
|---|---|---|---|
| ControlLogix 1756-L83E | [enip-logix](../apps/enip-logix) | 198.18.0.31:44818 | `simsLogixL83e`, `simsLogixL83eSlow` |
| CompactLogix 5069-L330ER | the same simulator | 198.18.0.32:44818 | none in the package |
| ControlLogix 1756-L85E (cheese plant) | [enip-cheese](../apps/enip-cheese) | 198.18.0.92:44818 | `simsCheeseLogix` |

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

**A gateway on another computer** (`SIMS_HOST`) cannot reach 198.18.0.x, so each PLC also listens on a TCP port of its own on
every address (`NETWORK_PORT` in its `install/sim.json`: 44831, 44832, 44892). With `SIMS_HOST` set, the console, which shares
the gateway's network namespace, rewrites 198.18.0.x:44818 to that port of `SIMS_HOST`
([rules.mjs](../gateway/console/src/rules.mjs), `planPlcs`). The Fuuz devices keep their addresses.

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
`off` before starting the stack to change it. What it remembers between checks is in a tmpfs, so a restarted gateway starts
with a clean slate. Each check also leaves a beat in the data volume: when the gateway stops, the console waits for the next
one before it exits to join the new gateway's network, because Docker does not retry a start it cannot join.

## Network

By default both compose files publish every port on this computer only. `SIMS_BIND=0.0.0.0` opens the MQTT broker, and in
`kojo.compose.yml` the simulators, to other computers: the broker and most simulators ask for no password. `GATEWAY_BIND=0.0.0.0` opens the
gateway and its console; set `CONSOLE_TOKEN` (and `CONSOLE_ALLOWED_HOSTS`) then. Without a token an open console shows its
pages and refuses every change: through a published port it cannot tell this computer from another. The console answers only to this computer's own names (localhost, an IP address, a private name such as
`.local` or `.ts.net`; `CONSOLE_ALLOWED_HOSTS` adds others). With `CONSOLE_TOKEN` set, cutting the WAN and changing the
proxy need the token, and the console page asks for it.

The `plant-floor` network (172.30.0.0/24) now holds only these two stacks: the gateway at .240–.242 and the broker at
.51. The WAN cut keeps private ranges open, so the gateway still reaches the simulators on the host while the cloud link
is cut.

## Files

| File | |
|---|---|
| `build.mjs` | `node install/build.mjs` → `install/dist/`: `gateway.compose.yml`, `broker.compose.yml`, the public README and marketplace manifest, `SHA256SUMS`. Checks every simulator (`../sources.json`) and bundle is in the README's tables and that the gateway image stays `:latest`. `--images` lists what the release builds (the gateway console); `--sums` writes `SHA256SUMS` again over everything in `dist/` (after the simulators and the app are added). `SIMS_RELEASE_REPO`, `SIMS_IMAGE_REGISTRY` and `SIMS_IMAGE_TAG` override where the files point (the release workflow sets them). |
| `release-state.mjs` | what is published: refuses a version that is, and says which image tags belong to it (the two release workflows) |
| `build-sims.mjs`, `sims-archive.mjs` | every simulator as the release ships it (above); `test/` its test, `test/lib.mjs <folder>...` starts built folders as the app does |
| `bundles.json` | the bundles the public README lists (titles and descriptions); each simulator's `sim.json` names the bundles it is in |
| `fuuz-packages.mjs` | where each simulator's Fuuz package lives: `apps/<id>/<name>@<version>.fuuz`, the version its `sim.json` names (`fuuz.package`, `fuuz.packageVersion`), the only copy. `build.mjs`, `build-sims.mjs` and `tools/sims-e2e.mjs` read it from there |
| `check-shared-flows.mjs` | `npm run check:shared-flows`: every package carries the same version and content of the shared flows (`simsDeviceDashboard`, `simsNativeSeed`, `simsIngestHealth`), each app has exactly one `.fuuz`, at its `sim.json` version, and no `.fuuz` lives outside `apps/<id>/` |
| `marketplace/` | `README.md` (the public repo's front page: what each simulator is and why to use it) and `fuuz.marketplace.json` (its Fuuz Marketplace manifest, listing id `factory-simulation-suite`, Edge); both go live in the public repo when the release is published (Releasing, below). Also `listing.json` + `images/` (the suite's whole listing page). The suite is the only listing: the simulators and Fuuz packages have none of their own |

## Adding a simulator

Start it in `../apps/<id>` from `../apps/_template` (add it to `../package.json`'s workspaces), with its
`install/sim.json`. Then, here:

1. Add it to `../sources.json` (title, short); the next release builds and ships it.
2. Add a row for it to the table in `marketplace/README.md`.
3. If it has a Fuuz package, put its export in the app folder and name it in `install/sim.json` ("The Fuuz packages", below).

## Releasing

`.github/workflows/sims-installer-release.yml` publishes everything from a tag (the tag keeps its old name):

```
git tag sims-installer-v1.0.0 && git push origin sims-installer-v1.0.0
```

It builds every simulator (`build-sims.mjs`), the fuuz-sim app for each OS (`binary/build.mjs pack`, then `exe
--target` per target: Windows on Windows, the Linux and macOS targets on Linux), and the gateway
console and Kōjō images (`build.mjs --images`) for linux/amd64 and linux/arm64, tagged `<version>` only.
It then runs `build.mjs` with the gateway compose pinned to that version, adds the simulators and the executables,
checks every archive against `sims.json`, writes `SHA256SUMS` over everything, signs it and creates release `v<version>` in the
public repo with the files, as a draft. Its macOS apps have not been started yet: the run's summary has the commands to
check them on a Mac (`binary/test/mac-check.sh`) and then publish the release. `binary/` must be in the released commit.

The public repo's front page (README, marketplace manifest, listing) changes only once the release can be downloaded.
The workflow commits it to a branch, `release-v<version>`, and makes the draft from that commit, so the tag that publishing
creates has the new manifest. The last command in the run's summary, run after publishing, moves the public repo's default
branch to that commit. It is refused if the default branch got other commits in the meantime: merge the tag there by hand
then. A pre-release, or a fix for an older line, leaves the front page alone.

After publishing, move the images' `latest` and `<major.minor>` tags: `gh workflow run sims-release-tags.yml -f
version=<version>` (in the run's summary too). It refuses a version that is not published, and never moves a tag back to an
older one. Until then `latest` is the last published release, which is right: Kōjō refuses the simulators of an older release.

Before anything is published the workflow checks that the commit is on `main`, runs the `sims tests` workflow on it,
and refuses a version that is already published: its files are never replaced. While a version is still a draft, running
it again replaces the draft's files. A version
`x.y.z-rc.N` is a pre-release: it gets its own image tag and a GitHub pre-release, and `latest` stays on the last full
release.

**The environment `release`.** The jobs that sign or publish run in it, and it holds the two secrets below. Set it up once
in the repository's settings, before the next `release-key.mjs`: Environments › New environment `release`; Required
reviewers: a person other than the one who releases, where there is one; Deployment branches and tags › Selected: branch
`main` and tag `sims-installer-v*`. Then no other branch or workflow can read the secrets. Until it is set up, GitHub makes an
empty one at the first run and the repository secrets of the same names are used, which any workflow of the repository can read.

It signs `sims.json` and `SHA256SUMS` with the secret `SIMS_SIGNING_KEY`. `node install/release-key.mjs` makes the key once: the private
key goes straight into the secret, the public one into `binary/src/release-keys.mjs` (commit it). The key cannot be read
back from GitHub, and an app only trusts the keys it was built with. To change keys: run it again, which adds a second key
(`SIMS_SIGNING_KEY_2`); releases are then signed with both. Once users have an app with the new key, `--replace
SIMS_SIGNING_KEY`, and put the new public key in `marketplace/README.md` (a test compares them). A key that is lost or leaked is replaced at once: users then have to update the app.

It also needs the secret `SIMS_RELEASE_TOKEN`: a token that can create releases in the public repo
(`Fuuz-Deployment/factory-simulation-suite`; fine-grained, Contents read/write). With this repository in the
Fuuz-Deployment org, the workflow's own `GITHUB_TOKEN` pushes the image (the org must let Actions create packages). Run
from another owner, `SIMS_RELEASE_TOKEN` must also be a classic token with `write:packages` of a user
(`SIMS_REGISTRY_USER`, default `csFuuz`) who can create packages in Fuuz-Deployment. A new image package starts private
on ghcr.io: set it to Public once, in the package's settings. The release job stops before publishing until every image
the compose files name can be pulled without signing in.

**Where it's hosted.** The images are in the Fuuz-Deployment org (`ghcr.io/fuuz-deployment/plant-sim-gateway-console` and
`plant-sim-kojo`);
the release files in `Fuuz-Deployment/factory-simulation-suite` (public). To move, set the repository's Actions
variables `SIMS_RELEASE_REPO`, `SIMS_IMAGE_OWNER` and `SIMS_REGISTRY_USER`, and change the defaults in `build.mjs` and
the gateway compose so a local build agrees. Change `DEFAULT_RELEASE_REPO` in `binary/src/release.mjs` too: the app
asks for a signature only from that repository.

## The Fuuz packages

Each simulator's Fuuz package has one home, its app folder: `apps/<id>/<name>@<version>.fuuz` (the name Fuuz gives
the download, built for `sims-gateway`), the package and version its `install/sim.json` names (`fuuz.package`,
`fuuz.packageVersion`). There is no second copy (the hand-kept `install/packages/` was retired on 2026-12-20). A new
export replaces the old file in its app folder (`git mv` the old one to the new name, or `git rm` it) and bumps
`fuuz.packageVersion`; `npm run check:shared-flows` (and `build.mjs`) fails on a second `.fuuz` in an app folder, a
version that isn't sim.json's, or a `.fuuz` anywhere else. The fuuz-sim app finds it from the release
`package.json`'s `repository.directory` (`sims/apps/<id>`) and shows its install URL. Run a new export through `fuuz/subscriptions-via-flow.mjs` before
committing it (see "Known issue: the installer rejects a second package" in [../fuuz/README.md](../fuuz/README.md)).
Their devices must reach the simulators at `host.docker.internal:<host port>` (the EtherNet/IP PLCs at their own fixed
addresses, above). The ones with device subscriptions create them with their package flow. `sap-odata-mock` has no
package. Every package must carry the same shared flows (`npm run check:shared-flows`).
Don't ship `retarget-gateway.mjs` copies of older exports: they carry older copies of the shared dashboard flows, which
would replace the newer ones in a tenant that installed a later package.
