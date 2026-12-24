# AI data center → Fuuz package (`simsAidc`)

```
EPMS / BMS gateway (Modbus TCP, unit 1) ──modbusTCP driver──▶ simsAidcModbus: 9 register-block subscriptions (every 1 s)

Prometheus /api/v1/query ──GET──▶ HTTP Client simsAidcPrometheus ─┐   simsAidcPoll (Edge flow, on the gateway)
   (dcgm-exporter × 72 + Slurm exporter, one instant query)        │   schedule: every minute + delay chain = every 5 s
                                                                   ▼
                        shape.jsonata: 288 GPUs → { gpus: {temp, util, power, thr}, summary } (~4 KB)
                                                                   │  POST /aidc/gpu
                                                                   ▼
            HTTP Server simsAidcIngestServer (gateway port 5742): subscription sims.simsAidcIngestServer.gpu
```

The live dashboard (`/simsAidc/plantSimAiDataCenterDashboard`, sims/fuuz/dashboards) streams both: the Modbus blocks
(decoded with the simulator's own point map) and the GPU snapshot (heat map, Slurm, DCGM power).

| Record | Ids |
|---|---|
| Devices | `simsAidcModbus` (modbusTCP, `host.docker.internal:5581`), `simsAidcPrometheus` (HTTPClient, `http://host.docker.internal:9491`), `simsAidcIngestServer` (HTTPServer :5742), `simsAidcIngestClient` (HTTPClient → 127.0.0.1:5742) |
| Subscriptions | `sims.simsAidcModbus.{site,cduA,cduB,upsA,upsB,plant,racks,crahs,setpoints}` (modbusValues, `continuousValues: true`), `sims.simsAidcIngestServer.gpu` (httpEndpoint) |
| Flow | `simsAidcPoll` (Edge, module `simsAidc`), bound as `sims-gateway.simsAidcPoll` |
| Dashboard | screen `plantSimAiDataCenterDashboard`, route `simsAidcDashboard`, in the shared Plant Simulators role |

The Modbus device is also listed in `sims/tools/fuuz-wire.mjs` (imported from `build.mjs`, one definition).

## Install
```powershell
node build.mjs                    # dist/fuuz-aidc.json
node install.mjs                  # dry run
node install.mjs --emit ./out     # GraphQL + variables for the API Explorer: 0-module … 5-package
$env:FUUZ_API_URL="https://<host>"; $env:FUUZ_API_KEY="<key>"; node install.mjs --apply   # or with a key
node package.mjs --emit ./out     # the Package Builder definition only
```
Then in Package Builder: open **Plant Sim AI Data Center**, lint, **Download as .fuuz File** (locks the version; bump
`package.version` in config.json for the next one).

**Installing into another tenant** hits the known installer issue (sims/fuuz/README.md): its `modbusValues` and
`httpEndpoint` subscriptions share types with the robot and MTConnect packages. Create the subscriptions with the
`1-records` document if the install stops at DeviceSubscription.

## Why one Prometheus query
The real alternative is scraping 72 dcgm-exporters (Prometheus text) from the edge. Sites already run Prometheus, its
API returns JSON, and one regex query on `__name__` returns every GPU's temperature, utilisation, power, clocks
event reasons and last XID plus the Slurm exporter in a single call. A GPU that fell off the bus has no series: its
slot in the snapshot stays `null` and the heat map shows it outlined in red.

## Status
The current version is `package.version` in config.json, the `.fuuz` in `sims/apps/ai-datacenter`. History: **1.0.0** was exported from mesIsa95 on 2026-11-29 (`Plant Sim AI Data Center@1.0.0.fuuz`, linter clean). It carries the shared `simsDeviceDashboard` flow as deployed then (1.22.0, which includes this pod's
layout). Live in mesIsa95: the gateway reads the Modbus blocks every second, `simsAidcPoll` posts the GPU snapshot
every 5 s, and the dashboard showed a clogged-tray scenario (four throttling GPUs on r02-ct07) within seconds over
both paths. Bump `package.version` in config.json for the next change.
