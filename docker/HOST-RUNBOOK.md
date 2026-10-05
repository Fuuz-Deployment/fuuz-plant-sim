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
In `.env`, set `SIM_EXTRA_HOSTS` to the PC's Tailscale names, so OPC UA clients on the tailnet accept
the endpoint the server advertises:
```
SIM_EXTRA_HOSTS=<pc-name>.<tailnet>.ts.net,<pc-name>,100.x.y.z
```
Leave everything else at its default. The default plant is `steel-processing`, size `S` (RF01, RF02,
CTL01, SL01, about 211 tags), at real time (factor 1), seed 20261004.

## 2. Build and start the local stack (no Fuuz)
```bash
docker compose --profile local-collect up -d --build
docker compose ps
```
This starts: `plant-sim` (OPC UA + control API), `questdb`, `ui` (console), `harness` (analytics + edge store monitoring), and `collector`
(OPC UA → QuestDB, standing in for the gateway until the edge flows exist).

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
Every port is published on all interfaces, so tailnet peers reach the PC directly:
- console `http://<pc-name>:8085`, sim API `http://<pc-name>:4851`
- OPC UA `opc.tcp://<pc-name>.<tailnet>.ts.net:4850/UA/PlantSim` (works only with `SIM_EXTRA_HOSTS` set)
- QuestDB `http://<pc-name>:9000`, PG `<pc-name>:8812`

If a peer cannot connect, allow the ports inbound on the Tailscale interface in the Windows firewall.
Docker Desktop usually adds rules only for private networks.

Optional, HTTPS for the console on the tailnet:
`tailscale serve --bg --https=443 http://localhost:8085`.

## 4. The Fuuz gateway (profile `gateway`), paired to mesIsa95
**Where Fuuz is.** The reactinfuuz tenants, mesIsa95 included, run on a **self-hosted Fuuz
production build**, not on the build cloud:
- app: https://react-in-fuuz.tail6b370b.ts.net
- API: https://api-react-in-fuuz.tail6b370b.ts.net

The gateway container reaches both over the tailnet.

**Image:** `public.ecr.aws/fuuz/production/native-app-device-gateway-server:latest`, the production
image (2026.9.1 on the PC). The build image does not fit a production instance.

**Ports and links:**
| What | Local | Tailnet |
|---|---|---|
| gateway UI | http://localhost:**5700** (5700–5750 published) | https://craighomepc.tail6b370b.ts.net:10000 |
| **netctl API** (WAN cut) | http://localhost:**4860**. This is *not* the gateway UI; netctl shares the gateway's network, so its port is published on the gateway service. | — |
| console | http://localhost:8085 | https://craighomepc.tail6b370b.ts.net:8443 |
| QuestDB console | http://localhost:9000 | https://craighomepc.tail6b370b.ts.net:9443 |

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

**The WAN cut must block Fuuz, which is reached through private addresses.** The cut normally keeps
private and Tailscale (100.64/10) ranges open, but the gateway reaches Fuuz through **fuuz-proxy**, a
private compose IP, and fuuz-proxy reaches it over the tailnet. So netctl resolves `FUUZ_CLOUD_HOSTS`
when you cut, inside the gateway's network, where Docker DNS maps the proxy aliases to fuuz-proxy's
address, and blocks those addresses first. The default list is the two proxy alias names, then the
real app and API hosts.

Check it after `POST /wan {"state":"down"}`:
- `GET /wan` lists the fuuz-proxy address (172.x) and the tailnet addresses under `cloud`, and
  `cloudUnresolved` is empty;
- the gateway UI shows it disconnected within a minute;
- `docker compose exec gateway wget -qO- --timeout 5 https://api.react-in-fuuz.tail6b370b.ts.net/health`
  fails, while `http://plant-sim:4851/health` still answers (if the gateway image has no `wget`, run the same two checks from netctl, which shares its network: `docker compose exec netctl curl -sk --max-time 5 …`).

**If `.env` came from an older `.env.example`**, its `FUUZ_CLOUD_HOSTS` lacks the proxy aliases and
the cut will not go offline. Copy the new line from `.env.example`.

**fuuz-proxy, the API name fix.** The gateway always calls the API at `api.` + the host you pair
to. The developer box serves its API at `api-react-in-fuuz.<tailnet>.ts.net`, so pairing failed
with `ENOTFOUND api.api-react-in-fuuz.tail6b370b.ts.net`.

`fuuz-proxy` (Caddy, profile `gateway`) fixes that:
- it answers to the names the gateway builds, `api.react-in-fuuz.tail6b370b.ts.net` and
  `api.api-react-in-fuuz.tail6b370b.ts.net`, as network aliases on the compose network;
- it presents a cert from a **local CA**, which the gateway trusts through `NODE_EXTRA_CA_CERTS`;
- it forwards everything, websockets included, to `FUUZ_UPSTREAM_API`, rewriting Host and SNI.

**For another developer box**, the aliases in docker-compose.yml, the site names in
`fuuz-proxy/Caddyfile` and `FUUZ_CLOUD_HOSTS` must all be `api.` + that tenant host.

1. Create the state folders, and the proxy's CA and cert **once per PC**. The keys stay on the PC:
   `fuuz-proxy/certs/` is gitignored and dockerignored, so never commit or copy them.
   ```bash
   mkdir -p gateway/.gatewaydata/appData gateway/.gatewaydata/drivers fuuz-proxy/certs
   cd fuuz-proxy/certs
   openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout ca-key.pem -out ca.pem \
     -subj "/CN=plant-sim fuuz-proxy local CA" \
     -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
   openssl req -newkey rsa:2048 -nodes -keyout key.pem -out cert.csr -subj "/CN=api.react-in-fuuz.tail6b370b.ts.net"
   printf 'subjectAltName=DNS:api.react-in-fuuz.tail6b370b.ts.net,DNS:api.api-react-in-fuuz.tail6b370b.ts.net\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' > san.ext
   openssl x509 -req -in cert.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -days 825 -out cert.pem -extfile san.ext
   openssl verify -CAfile ca.pem cert.pem          # -> cert.pem: OK
   cd ../..
   ```
   The proxy reads `cert.pem` and `key.pem`; the gateway mounts only `ca.pem`. This recipe was
   checked with OpenSSL 3.0 (`openssl verify` OK, both SANs present).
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
   Then open **http://localhost:5700** (tailnet: https://craighomepc.tail6b370b.ts.net:10000).
   Set `configSyncIntervalSeconds` to 60 in the same config.json if it is not already.
5. **Pair** from the gateway UI to the self-hosted **reactinfuuz** instance
   (https://react-in-fuuz.tail6b370b.ts.net), tenant **mesIsa95**:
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
- `plantSimOpcua`: OPCUA Client, endpoint `opc.tcp://plant-sim:4850/UA/PlantSim`, security None,
  anonymous. Browse `ENT-ACME/SITE-DETROIT/AREA-ROLLFORM`.
- `plantSimQuestdb`: QuestDB, server `questdb`, ilpPort 9000, pgPort 8812, user `admin`, password
  `quest`, TLS off. Run its `status` function.

## 5. Day to day
```bash
docker compose --profile local-collect --profile gateway logs -f plant-sim collector
docker compose --profile local-collect --profile gateway down        # stop, keep data
docker compose --profile local-collect --profile gateway down -v     # stop and WIPE QuestDB + sim state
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
