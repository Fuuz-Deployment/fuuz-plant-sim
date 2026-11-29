# ai-datacenter: AI data center pod simulator

One AI pod as its monitoring sees it: **4 liquid-cooled NVIDIA GB200 NVL72 racks (288 GPUs)**, 2 CDUs, 2 CRAHs,
dry coolers with a trim chiller, 2N UPS and the EPMS totals (IT kW, facility kW, PUE). One physical model drives
every interface, so a pump failure shows everywhere at once. Design and sources: [PROTOCOL.md](PROTOCOL.md).

| Interface | Container port | Host port | What |
|---|---|---|---|
| Modbus TCP | 502 | 5581 | EPMS / BMS integration gateway: unit 1 = consolidated map (what Fuuz reads), units 10–51 = one asset each |
| dcgm-exporter | 9400 | 9481 | `/metrics` (Prometheus text, every GPU), `/node/<host>/metrics` |
| Prometheus API | 9090 | 9491 | `/api/v1/query?query=…` over the exporters and a Slurm exporter |
| Redfish | 80 | 8481 | `/redfish/v1`: tray BMCs, rack chassis, `ThermalEquipment/CDUs` |
| slurmrestd | 6820 | 6881 | `/slurm/v0.0.41/jobs`, `/nodes` |
| Config UI + API | 8080 | 7081 | the shared sim UI: tags, faults, alarms, scenarios, settings |

On the `plant-floor` network: `172.30.0.81` (service name `ai-datacenter`).

```powershell
docker compose -f apps/ai-datacenter/docker-compose.yml up -d --build      # from sims/ (or the root compose)
curl.exe "http://localhost:9491/api/v1/query?query=max%20by%20(rack)%20(DCGM_FI_DEV_GPU_TEMP)"
npm test -w @plant-sim/ai-datacenter                                       # 20 tests: model, Modbus, HTTP
node apps/ai-datacenter/tools/make-preset.mjs                              # after editing src/points.mjs
```

## What moves
- **Workload:** a 216-GPU pre-training job on R01–R03 (iteration power ripple, a 90 s checkpoint every 30 min,
  crash and restart from checkpoint on an XID), inference on R04 trays 1–12 following a daily load curve, short
  fine-tune jobs on R04 trays 13–18. The Device page states (Training, Checkpoint, Restarting, Idle, Drained) force
  the training phase.
- **Thermal:** GPU die and HBM temperatures lag the power and follow the coolant supply and the tray's flow;
  thermal slowdown above 85 °C, power cap from holding register 1005.
- **Cooling:** two CDUs on differential-pressure control with duty / standby pumps, PG25 secondary loop, heat
  exchangers onto facility water; dry coolers and a trim chiller follow the outdoor temperature over the day.
- **Power:** rack A / B feeds onto UPS-A / UPS-B, efficiency by load, battery and generator on a utility outage.

## Fault scenarios (Scenarios page)
CDU duty pump failover · CDU-A lost · leak at CDU-B · clogged cold plates on one tray · GPU falls off the bus (XID 79,
job requeued) · utility outage · heat wave + chiller trip · grid demand response (GPU cap 800 W) · CRAH-1 fails ·
UPS-A fails · checkpoint now · management network flap. Each is a set of **Protocol settings** (`cduAPump1Fail`,
`blockedTray`, `xidGpu`, `utilityOutage` …) you can also flip by hand. Tag faults (stuck, drift, bad quality …) work
on every Modbus point; bad quality reads 0x8000.

## Fuuz
[fuuz/](fuuz/README.md): the Modbus device and its 9 register-block subscriptions (in `sims/tools/fuuz-wire.mjs`),
an edge flow that polls Prometheus every 5 s and posts a GPU snapshot into an HTTP Server subscription, and the live
dashboard (rack heat map, cooling, power, PUE) in `sims/fuuz/dashboards`.
