# ai-datacenter: AI data center pod simulator

One AI pod as its monitoring sees it: **4 liquid-cooled NVIDIA GB200 NVL72 racks (288 GPUs)**, 2 CDUs, 2 CRAHs,
dry coolers with a trim chiller, 2N UPS and the EPMS totals (IT kW, facility kW, PUE). One physical model drives
every interface, so a pump failure shows everywhere at once. Design and sources: [PROTOCOL.md](PROTOCOL.md).

| Interface | Port | Default without the app | What |
|---|---|---|---|
| Modbus TCP | 5581 | 502 | EPMS / BMS integration gateway: unit 1 = consolidated map (what Fuuz reads), units 10–51 = one asset each |
| dcgm-exporter | 9481 | 9400 | `/metrics` (Prometheus text, every GPU), `/node/<host>/metrics` |
| Prometheus API | 9491 | 9090 | `/api/v1/query?query=…` over the exporters and a Slurm exporter |
| Redfish | 8481 | 80 | `/redfish/v1`: tray BMCs, rack chassis, `ThermalEquipment/CDUs` |
| slurmrestd | 6881 | 6820 | `/slurm/v0.0.41/jobs`, `/nodes` |
| Config UI + API | 7081 | the core's | the shared sim UI: tags, faults, alarms, scenarios, settings |

The fuuz-sim app starts it with the ports in the first column (the environment in
[install/sim.json](install/sim.json)); the Fuuz gateway, in Docker, reaches it at `host.docker.internal` on those
ports.

## Run from source

Node.js 22.18 or later (it runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` type-checks it). From the repo root:

```powershell
npm ci
npm test                                   # model, Modbus, HTTP
$env:PRESET='nvidia-gb200-nvl72-pod'; $env:UI_PORT='7081'; $env:PROTOCOL_PORT='5581'; $env:DCGM_PORT='9481'
$env:PROM_PORT='9491'; $env:REDFISH_PORT='8481'; $env:SLURM_PORT='6881'; npm start
curl.exe "http://localhost:9491/api/v1/query?query=max%20by%20(rack)%20(DCGM_FI_DEV_GPU_TEMP)"
npm run preset                             # after editing src/points.ts
```

`npm start` runs `node src/main.ts`. The environment it reads: `PROTOCOL_PORT` (Modbus), `DCGM_PORT`, `PROM_PORT`,
`REDFISH_PORT`, `SLURM_PORT`, `ADVERTISE_HOST` and `ADVERTISE_<MODBUS|DCGM|PROM|REDFISH|SLURM>_PORT` (the addresses
the Device page shows; default the listening ports), plus the core's `PRESET`, `STATE_FILE`, `UI_PORT`,
`DEVICE_NAME`, `SEED` and `TIME_FACTOR`.

## What moves
- **Workload:** a 216-GPU pre-training job on R01–R03 (iteration power ripple, a 90 s checkpoint every 30 min,
  crash and restart from checkpoint on an XID), inference on R04 trays 1–12 following a daily load curve, short
  fine-tune jobs on R04 trays 13–18. The Device page states (Training, Checkpoint, Restarting, Idle, Drained) force
  the training phase.
- **Thermal:** GPU die and HBM temperatures lag the power and follow the coolant supply and the tray's flow;
  thermal slowdown above 85 °C, power cap from holding register 1005. At `gpuShutdownC` a GPU switches off (0 W, still on
  the bus) and starts again below `gpuSlowdownC`.
- **Cooling:** two CDUs on differential-pressure control with duty / standby pumps, PG25 secondary loop, heat
  exchangers onto facility water; dry coolers and a trim chiller follow the outdoor temperature over the day.
- **Power:** rack A / B feeds onto UPS-A / UPS-B, efficiency by load, battery and generator on a utility outage. With both UPS failed
  the racks are dark: IT load 0, PUE reads 0.

## Fault scenarios (Scenarios page)
CDU duty pump failover · CDU-A lost · leak at CDU-B · clogged cold plates on one tray · GPU falls off the bus (XID 79,
job requeued) · utility outage · heat wave + chiller trip · grid demand response (GPU cap 800 W) · CRAH-1 fails ·
UPS-A fails · checkpoint now · management network flap. Each is a set of **Protocol settings** (`cduAPump1Fail`,
`blockedTray`, `xidGpu`, `utilityOutage` …) you can also flip by hand. Tag faults (stuck, drift, bad quality …) work
on every Modbus point; bad quality reads 0x8000.

## Fuuz
[fuuz/](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/ai-datacenter/fuuz/README.md): the Modbus device and its 9 register-block subscriptions (in `sims/tools/fuuz-wire.mjs`),
an edge flow that polls Prometheus every 5 s and posts a GPU snapshot into an HTTP Server subscription, and the live
dashboard (rack heat map, cooling, power, PUE) in `sims/fuuz/dashboards`.
