# plant-sim on the home PC (Docker Desktop + Tailscale)

Written for: whoever runs the stack on the PC. Every command runs from this folder
(`external/plant-sim/docker` on branch `worktree-plant-sim`). The build container has no docker, so
**nothing here has been run yet**. Items marked **CHECK** are the first-boot unknowns. Report back
what you see for each.

## 0. Before you start
- Docker Desktop (WSL2 backend) running. Tailscale running on the PC.
- Free host ports: **4850, 4851, 4852, 4853, 4860, 8085, 9000, 8812, 9003, 5700–5750.**
  - Running ACE uses 4840–4842, 8080/8081, 8098, 8099, 27017 and 5500–5550; parity-lab uses
    5600–5650. Neither collides.
  - If something else holds 9000 or 8812 (Portainer often takes 9000), set `QDB_HTTP_PORT` /
    `QDB_PG_PORT` in `.env`. Inside the stack everything still talks to `questdb:9000`.

## 1. Configure
```bash
cp .env.example .env
```
Leave it at its defaults.

The engine runs on the PC itself, not in this stack: in the fuuz-sim app, or from source (Node 22):
```bash
cd ../sim && npm ci
STATE_FILE=./plant.json DEFAULT_PLANT=steel-processing npm start     # OPC UA :4850, control API :4851
```
For OPC UA clients on the tailnet, start it with `OPCUA_ALT_HOSTS` set to its default list plus the PC's Tailscale
names, so they accept the endpoint the server advertises:
```
OPCUA_ALT_HOSTS=plant-sim,localhost,127.0.0.1,host.docker.internal,<pc-name>.<tailnet>.ts.net,<pc-name>,100.x.y.z
```
`QDB_HTTP=http://localhost:9000` sends sim_truth and backfill to this stack's QuestDB. The default plant is
`steel-processing`, size `S` (RF01, RF02, CTL01, SL01, about 211 tags), at real time (factor 1), seed 20261004.

## 2. Build and start the local stack (no Fuuz)
```bash
docker compose --profile local-collect up -d --build
docker compose ps
```
This starts `questdb`, `ui` (console), `harness` (analytics + edge store monitoring), and `collector`
(OPC UA → QuestDB, standing in for the gateway until the edge flows exist). They reach the engine on the PC at
`host.docker.internal:4850` / `:4851`.

Verify:
| Check | Expect |
|---|---|
| `curl http://localhost:4851/health` | `ok: true`, `plant.type: steel-processing`, `questdb.ddlApplied: true` |
| http://localhost:8085 | the console. The Plant tab shows six plant types; Floor shows 4 coil lines. |
| `curl http://localhost:4852/stats` | `opcua.connected: true`, `subscribedTags` ≈ 200, `rowsPerSec.total` > 0 |
| http://localhost:9000 (QuestDB console) | `select count() from signal_raw` grows; `select * from machine_state` has rows |
| **CHECK** `docker compose ps` shows `questdb` health | if *unhealthy* while http://localhost:9003 says `Healthy`, the healthcheck needs a `bash` the image lacks. Nothing depends on it, so report it and carry on. |

Optional history for the trends (7 sim-days of steel, about 4 min):
```bash
curl -X POST http://localhost:4851/backfill -H 'content-type: application/json' -d '{"days":7}'
curl http://localhost:4851/backfill/<jobId>
```

## 3. Tailscale
Every port except netctl's (4860, this computer only) is published on all interfaces, so tailnet peers reach the PC directly:
- console `http://<pc-name>:8085` (it passes `/api/netctl` on, so a peer can cut the WAN link), sim API `http://<pc-name>:4851` (only with the engine from source: in the app it answers this computer only)
- OPC UA `opc.tcp://<pc-name>.<tailnet>.ts.net:4850/UA/PlantSim` (works only with those names in `OPCUA_ALT_HOSTS`)
- QuestDB `http://<pc-name>:9000`, PG `<pc-name>:8812`

If a peer cannot connect, allow the ports inbound on the Tailscale interface in the Windows firewall.
Docker Desktop usually adds rules only for private networks.

Optional, HTTPS for the console on the tailnet:
`tailscale serve --bg --https=443 http://localhost:8085`.

## 4. The Fuuz gateway (profile `gateway`), paired to mesIsa95
**Where Fuuz is.** The reactinfuuz tenants, mesIsa95 included, run on a **self-hosted Fuuz
developer box**, which identifies as a *build* environment:
- app: https://<fuuz-host>.<tailnet>.ts.net
- API: https://api-<fuuz-host>.<tailnet>.ts.net

The gateway container reaches both over the tailnet.

**Image:** `public.ecr.aws/fuuz/build/native-app-device-gateway-server:latest`, the **build** image
(2026.9.1.987 on the PC). The production image refuses to connect: "the production version cannot
connect to Fuuz build environments".

**Socket checks** (`tools/sio-check.mjs`) cover the Socket.IO bus (`/subscription`), which carries
subscriptions and live values. Measured from the build container on 2026-10-05:
- direct to the API host `api-<fuuz-host>.<tailnet>.ts.net`: websocket, polling and upgrade all
  connect and stay up;
- the **app** host `<fuuz-host>.<tailnet>.ts.net` does **not** serve the bus (`server error` on
  every transport).

The script's header has the `docker run` line for testing through fuuz-proxy on the compose network.

**Ports and links:**
| What | Local | Tailnet |
|---|---|---|
| gateway UI | http://localhost:**5700** (5700–5750 published) | **http://<pc-name>.<tailnet>.ts.net:5700**, plain HTTP and direct, never through a Tailscale Serve HTTPS port (see below) |
| **netctl API** (WAN cut) | http://localhost:**4860**. This is *not* the gateway UI; netctl shares the gateway's network, so its port is published on the gateway service. | — |
| console | http://localhost:8085 | https://<pc-name>.<tailnet>.ts.net:8443 |
| QuestDB console | http://localhost:9000 | https://<pc-name>.<tailnet>.ts.net:9443 |

**Open the gateway UI directly, over plain HTTP.** The UI page opens its IPC websocket on
`WS_IPC_PORT` (5700) at the **same host** it was loaded from. Behind a Tailscale Serve HTTPS port
(the old https://…:10000), the websocket cannot connect, and the UI looks unauthenticated. That
serve has been removed. Use http://<pc-name>.<tailnet>.ts.net:5700 on the tailnet, or
http://localhost:5700 on the PC.

**Never enable gateway auto-update in Docker. Update by pulling the image.** With *Automatic updates* on in
the gateway's settings in Fuuz, every start logs "Updater: Updates available … updating gateway and drivers", and
then the process exits to apply an update that cannot stick in a container. On 2026-10-05 that meant a clean exit
(code 0) about every 50 s, 53+ restarts, every subscription socket dropped, and the "No authentication token" error
repeating on each start. The record showed `hasUpdates: true` and an uptime of about 51 s. To update:
`docker compose --profile gateway pull gateway`, then `docker compose --profile gateway up -d --force-recreate gateway netctl`.

The gateway's settings live on its **record in Fuuz** (DeviceGateway) and are applied at each config sync, so local
edits do not hold. Recommended for plant-sim:
- Automatic updates **off**;
- log level **info**;
- status sync **30 s** (10 s only for the cloud-offline demo, GATEWAY-DEMO.md F2; 5 s is needlessly chatty);
- notification address only if someone reads it.

**State:** `./gateway/.gatewaydata/` (gitignored, never commit). `config.json` there has
`configSyncIntervalSeconds: 60` for the demo (default 900), so new devices and subscriptions are
picked up within a minute.

**netctl and the gateway restart together.** netctl runs in the gateway's network namespace. Every
time the gateway restarts or is recreated, netctl loses its network and :4860 refuses connections.
Compose restarts netctl when it restarts the gateway (`depends_on … restart: true`). After anything
else restarts the gateway (a Docker Desktop restart, `docker restart`, a crash), recreate both:
```bash
docker compose --profile gateway up -d --force-recreate gateway netctl
```

**fuuz-proxy, the host-name fix for developer boxes.** The gateway builds the host names it calls
itself, and none of them resolve for a self-hosted developer box:
1. at pairing, the API is `api.` + the host you pair to. React-in-Fuuz serves its API at
   `api-<fuuz-host>.<tailnet>.ts.net`, which gave `ENOTFOUND api.api-<fuuz-host>…`;
2. after sign-in, the tenant hands out its **internal** host `<fuuz-host>.mfgx.localhost`. The
   gateway then calls `api.<fuuz-host>.mfgx.localhost/application` and the internal host itself.

`fuuz-proxy` (Caddy, profile `gateway`) answers to all four names as network aliases on the compose
network:

| Name the gateway calls | Forwarded to |
|---|---|
| `api.<FUUZ_PAIR_HOST>` | `FUUZ_UPSTREAM_API` |
| `api.<FUUZ_UPSTREAM_API>` | `FUUZ_UPSTREAM_API` |
| `api.<FUUZ_INTERNAL_HOST>` | `FUUZ_UPSTREAM_API` |
| `<FUUZ_INTERNAL_HOST>` | `FUUZ_UPSTREAM_APP` |

It presents a cert from a **local CA**, which the gateway trusts through `NODE_EXTRA_CA_CERTS`, and
rewrites Host and SNI. Websockets work.

**One place to configure:** the four values in `.env` (`FUUZ_PAIR_HOST`, `FUUZ_UPSTREAM_API`,
`FUUZ_UPSTREAM_APP`, `FUUZ_INTERNAL_HOST`; the defaults are React-in-Fuuz). They drive the compose
aliases, the Caddyfile site names, the cert SANs and the netctl cut list. For another developer box,
change `.env`, re-run `make-certs.sh`, then recreate fuuz-proxy and the gateway.

**The WAN cut must block Fuuz, which is reached through private addresses.** The cut normally keeps
private and Tailscale (100.64/10) ranges open, but the gateway reaches Fuuz through fuuz-proxy, a
private compose IP, and fuuz-proxy reaches it over the tailnet. So when you cut, netctl resolves its
list inside the gateway's network, where Docker DNS maps every proxy alias to fuuz-proxy's address,
and blocks those addresses first. The list is derived from the same `.env` values: the proxy path plus
the real API and app hosts. Add more with `FUUZ_CLOUD_HOSTS_EXTRA`. An old `FUUZ_CLOUD_HOSTS` line in
`.env` is no longer read.

Check it after `POST /wan {"state":"down"}`:
- `GET /wan` lists the fuuz-proxy address (172.x) and the tailnet addresses under `cloud`, and
  `cloudUnresolved` is empty;
- the gateway UI shows it disconnected within a minute;
- from netctl, which shares the gateway's network,
  `docker compose exec netctl curl -sk --max-time 5 https://api.<fuuz-host>.mfgx.localhost/health`
  fails, while `curl -s http://host.docker.internal:4851/health` (the engine on the PC) still answers.

1. Create the state folders, and the proxy's CA and cert:
   ```bash
   mkdir -p gateway/.gatewaydata/appData gateway/.gatewaydata/drivers
   sh fuuz-proxy/make-certs.sh        # -> cert.pem: OK, then the four SANs
   ```
   - The CA is made once and kept, so the gateway's trust survives a re-issue. The server cert is
     re-issued on every run.
   - Keys stay in `fuuz-proxy/certs/` (gitignored and dockerignored): never commit or copy them.
   - The proxy reads `cert.pem` and `key.pem`; the gateway mounts only `ca.pem`.
   - Tested here with OpenSSL 3.0: `verify` OK, re-run keeps the CA, an `.env` with CRLF line endings
     works, and the API key is never read.
   - If you already made certs by hand with the same CA file names, the script keeps that CA.
2. **First boot writes the gateway's config.** Its default port is 5500, which this compose does not
   publish (the ACE gateway owns host 5500):
   ```bash
   docker compose --profile gateway up -d gateway
   docker compose stop gateway
   ```
3. **CHECK: set the port to 5700** in `gateway/.gatewaydata/appData/config.json`. Change the
   field that holds `5500` to `5700`. The parity-lab gateway did exactly this with 5600; its file is
   the reference: `external/parity-lab/gateway/.gatewaydata/appData/config.json` on this PC.
   Container and host ports must match, because the UI advertises its own port.
4. Start the gateway and netctl:
   ```bash
   docker compose --profile local-collect --profile gateway up -d --build
   ```
   Then open **http://localhost:5700** (tailnet: http://<pc-name>.<tailnet>.ts.net:5700).
   Set `configSyncIntervalSeconds` to 60 in the same config.json if it is not already.
5. **Pair** from the gateway UI to the self-hosted **reactinfuuz** instance
   (https://<fuuz-host>.<tailnet>.ts.net), tenant **mesIsa95**:
   - sign in as Craig;
   - name the gateway `plant-sim-gateway`.

   **This creates a DeviceGateway record in mesIsa95: Craig's approval.**
6. **CHECK: drivers.** The gateway's driver list must include **QuestDB** (`questdb`) and **OPCUA
   Client** (`opcuaClient`). If QuestDB is missing, the driver bundle is older than the driver; let
   the gateway update its drivers, or re-pull the image.
7. netctl: `curl http://localhost:4860/wan` returns `{"state":"up"}` and `cloudHosts` lists the two
   Fuuz hosts. Do not cut the WAN yet. Connection refused on :4860 means netctl lost the gateway's
   network; recreate both (above).
   **CHECK:** if a later `POST /wan` fails with an iptables error, add
   `IPTABLES: iptables-legacy` and `IP6TABLES: ip6tables-legacy` under `netctl.environment`.

**Stop after pairing.** Devices, subscriptions A/B, models and flows are Phase F steps. Each has its
own approval, and the runbook for them (`edge/DEPLOY.md`) is still being written. If Craig wants
first light now, these are **read-only** checks once he approves creating two devices:
- `plantSimOpcua`: OPCUA Client, endpoint `opc.tcp://host.docker.internal:4850/UA/PlantSim`, security None,
  anonymous. Browse `ENT-ACME/SITE-DETROIT/AREA-ROLLFORM`.
- `plantSimQuestdb`: QuestDB, server `questdb`, ilpPort 9000, pgPort 8812, user `admin`, password
  `quest`, TLS off. Run its `status` function.

## The EtherNet/IP PLC addresses (the Factory Simulation Suite's simulators)

The suite's EtherNet/IP PLC simulators each listen on 44818 of a fixed address of their own, because Fuuz's
`ethernetIpPlc` driver takes an IP and no port: 198.18.0.31 (ControlLogix L83E), 198.18.0.32 (CompactLogix L330ER)
and 198.18.0.92 (cheese plant). On this PC they are on `Loopback Pseudo-Interface 1` (added 2026-12-19, kept across
restarts). From an elevated PowerShell:
```powershell
# add (once)
foreach ($ip in '198.18.0.31','198.18.0.32','198.18.0.92') { New-NetIPAddress -InterfaceAlias 'Loopback Pseudo-Interface 1' -IPAddress $ip -PrefixLength 32 -SkipAsSource $true }
# check
Get-NetIPAddress -IPAddress 198.18.*
# remove
foreach ($ip in '198.18.0.31','198.18.0.32','198.18.0.92') { Remove-NetIPAddress -IPAddress $ip -Confirm:$false }
```
Docker Engine here runs inside WSL, where `host.docker.internal` is the WSL VM, but a container still reaches these
addresses: its packets go out the WSL VM's default route to Windows, which owns them. Checked from a container on
`plant-floor` with both Logix controllers and the cheese plant running natively on their addresses.

## 5. Day to day
```bash
docker compose --profile local-collect --profile gateway logs -f collector
docker compose --profile local-collect --profile gateway down        # stop, keep data
docker compose --profile local-collect --profile gateway down -v     # stop and WIPE QuestDB
```
- To change plant type, use the console's Plant tab, or `POST /plant`. After a swap, gateway
  subscriptions must be re-pointed (the tag lists change).
- The analytics harness (:4853) is a default service: `/ingest` (edge store monitoring), `/offline-budget`, the 5-minute streams and scoring. Check it with `curl http://localhost:4853/ingest`.

## What to report back
- The output of `docker compose ps`.
- The `/health` and `/stats` JSON.
- Anything that failed to build, with the log tail.
- The answer to each **CHECK**: questdb health, the config.json port field name, driver list, iptables.
- The gateway name and id after pairing.
