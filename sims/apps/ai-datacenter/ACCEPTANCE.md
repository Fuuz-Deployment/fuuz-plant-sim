# ai-datacenter acceptance (run on the host, against the compose stack)

Start: `docker compose -f apps/ai-datacenter/docker-compose.yml up -d --build` (from sims/), or the root compose.
Host ports: Modbus 5581, dcgm-exporter 9481, Prometheus 9491, Redfish 8481, slurmrestd 6881, UI 7081. On plant-floor:
`ai-datacenter` / 172.30.0.81 at 502, 9400, 9090, 80, 6820.

## 1. Any client
- [ ] Modbus (any master, unit 1): input registers 0–22 hold the site block; PUE ×1000 around 1150–1250; holding
      1000–1008 hold the setpoints (30.0 °C → 300). Unit 11 address 0 = unit 1 address 100. Unit 99: no reply.
- [ ] Write holding 1005 = 800 (GPU power cap): IT kW in input register 2 drops ~25 % within 30 s; 100 → exception 03.
- [ ] `curl localhost:9481/metrics`: 288 `DCGM_FI_DEV_GPU_TEMP{…}` lines with dcgm-exporter labels.
- [ ] `curl "localhost:9491/api/v1/query?query=max%20by%20(rack)%20(DCGM_FI_DEV_GPU_TEMP)"`: four series.
- [ ] `curl localhost:8481/redfish/v1/ThermalEquipment/CDUs/1/SecondaryCoolantConnectors/1`: supply / return / flow / ΔP.
- [ ] `curl localhost:6881/slurm/v0.0.41/jobs`: the pre-training job on `r01-ct[01-18],r02-ct[01-18],r03-ct[01-18]`.

## 2. Scenarios (UI → Scenarios), each seen on Modbus and HTTP
- [ ] CDU-A duty pump fails: input 110 (pump 1 state) = 3, 111 → 1 after ~6 s; site alarm word 2 bit 1.
- [ ] CDU-A lost: loop flow < 80 %, GPUs > 85 °C, `DCGM_FI_DEV_CLOCKS_EVENT_REASONS` 0x20, word 1 bits 3 and 5.
- [ ] Clogged cold plates on r02-ct07: only that tray's 4 GPUs throttle (heat map: four outlined cells).
- [ ] XID 79 on r03-ct11 GPU 2: the GPU leaves /metrics, Redfish GPU_2 Critical, Slurm job NODE_FAIL → requeued,
      training racks idle ~4 min.
- [ ] Utility outage: UPS mode 3 (battery), SOC falls, generator after 15 s, utility state 2.
- [ ] Heat wave + chiller trip, demand response cap, CRAH-1, UPS-A, checkpoint, network flap.
- [ ] Tag fault "bad quality" on any point: its register reads 0x8000 (int16) / 0xFFFF.

## 3. Fuuz (tenant mesIsa95, gateway plant-sim-gateway)
- [ ] Device `simsAidcModbus` connected; its 9 subscriptions publish (Event Explorer).
- [ ] Edge flow `simsAidcPoll` bound to the gateway; `sims.simsAidcIngestServer.gpu` receives a snapshot every 5 s.
- [ ] Dashboard `/simsAidc/plantSimAiDataCenterDashboard`: site gauges, heat map, cooling, power, alarms and trends
      update live; a scenario shows up within seconds.
- [ ] Package `simsAidc` 1.0.0 lints clean and exports.

## Verified here
- `npm test` (21 tests): the model (steady state, checkpoint, pump failover, CDU loss with throttling, clogged tray,
  XID restart, utility outage, power cap, leak isolation), Modbus over the wire with modbus-serial, every HTTP face,
  device faults on every port, and the Fuuz edge flow's PromQL + JSONata shape against the running sim.
- The image builds and runs on plant-floor; the gateway container resolves `ai-datacenter` and gets answers from it.
- Not verified: a real CDU / UPS register map (ours is modelled, PROTOCOL.md), HTTPS / auth on Redfish, Kepware or
  Ignition against the Modbus map.
