# ai-datacenter: what an AI data center exposes to monitoring, and what this simulator serves

Research notes and design decisions for the AI pod simulator. Labels: **[C:Sn]** confirmed by a source below,
**[U]** unconfirmed (general industry knowledge, to check against a real site), **[DESIGN]** our choice.

## 1. What a modern AI hall is made of, and who talks which protocol

| Layer | Equipment (typical) | Native monitoring interfaces | Fuuz gateway can read it? |
|---|---|---|---|
| GPU compute | NVIDIA GB200 NVL72 racks: 18 compute trays (2 Grace CPU + 4 Blackwell GPU each), NVLink switch trays, 8 × 33 kW power shelves, ~132 kW per rack [C:S3, S4] | **DCGM** via **dcgm-exporter** (Prometheus text on :9400) [C:S1, S2]; **Redfish** on each tray BMC; NVIDIA rack management; scraped into **Prometheus** | HTTP Client (edge poll flow) |
| Scheduler | Slurm (or Kubernetes) | **slurmrestd** REST (JSON, :6820), Prometheus Slurm exporters | HTTP Client |
| Liquid cooling | In-row or in-rack **CDUs** (liquid-to-liquid, secondary loop "TCS" on PG25, primary "FWS"), rack manifolds, leak detection | **Modbus TCP**, **BACnet/IP**, **SNMP**, REST; Redfish for liquid cooling (2023.1) [C:S5, S6, S7] | **Modbus TCP: native** |
| Air side | CRAH / fan walls for the 10–20 % of heat cold plates do not capture | BACnet/IP, Modbus TCP, SNMP [U] | Modbus TCP: native |
| Heat rejection | Dry coolers, adiabatic coolers, trim chillers | BACnet/IP, Modbus TCP via the plant PLC [U] | Modbus TCP: native |
| Power | MV switchgear, 2N UPS (A / B), busway with tap-off units, rack PDUs / power shelves, generators, EPMS meters | **Modbus TCP** (EPMS standard), SNMP (UPS cards, PDUs), Redfish (PDU v1) [C:S8 for PDUs; U for the rest] | Modbus TCP: native |
| Site totals | EPMS / DCIM: IT kW, facility kW, PUE | Modbus TCP gateway, BACnet, REST / OPC UA in DCIM products [U] | Modbus TCP: native |

**The gateway's drivers** (sims/SIMULATOR-OPPORTUNITIES.md): OPC UA, EtherNet/IP, Modbus TCP, MQTT / Sparkplug,
HTTP Client / Server. No SNMP and no BACnet. So the simulator does not speak SNMP or BACnet **[DESIGN]**: every
facility point real sites expose over BACnet or SNMP is also commonly available over Modbus TCP, either natively
(CDUs, UPS, meters) or through the BMS / EPMS integration gateway sites already run for that purpose.

## 2. Decisions

1. **One simulator is one AI pod** (a scalable unit): 4 GB200 NVL72 racks = 72 compute trays = **288 GPUs**, 2 CDUs,
   2 CRAHs, a dry cooler + trim chiller plant, 2N UPS. One physical model drives everything, so the protocols
   agree: a CDU pump failure shows on Modbus (flow, DP, pump states, alarm word), in DCGM (GPU temperatures,
   clocks event reasons), in Redfish (CDU pump health, GPU sensor health) and in the EPMS power.
2. **Facility gear over Modbus TCP**, as an **EPMS / BMS integration gateway** (unit 1 consolidated map, plus each
   asset on its own unit id). Reason: the Fuuz Modbus driver connects with `jsmodbus`'s default **unit id 1**
   and has no unit id setting (read from the driver bundle `modbusTCP-2026.9.1`, `new client.TCP(socket)`), so a
   single device with one consolidated map is what Fuuz can read; real sites present exactly this to SCADA/MES.
3. **GPUs and jobs over HTTP**, the way they are really exposed: dcgm-exporter text, the **Prometheus query API**
   over the exporters (what a site integrator actually queries: one JSON call for 288 GPUs instead of 72 scrapes),
   Redfish, slurmrestd. Fuuz reads Prometheus with an **edge poll flow** (HTTP Client) like the MTConnect package.
4. **Values move like a real hall** (src/model.ts): synchronous training load with an iteration power ripple and
   periodic checkpoints (the whole training partition drops ~250 kW for 90 s, then steps back up, a known AI-load
   signature on the power chain [U: magnitude]), diurnal inference load, short fine-tune jobs, first-order thermal
   lags (GPU die 8 s, HBM 15 s, manifolds 20 s, CDU supply 30 s, air 30–60 s, facility water 120 s).

## 3. Modbus TCP map (EPMS / BMS gateway) [DESIGN, modelled on vendor maps]

Port 502. Function codes 3, 4, 6, 16 (anything else → exception 01). 0-based wire addresses.

- **Unit ids:** 0, 1 and 255 = consolidated map (all blocks at their base address). Per asset: 10 site, 11 CDU-A,
  12 CDU-B, 21 UPS-A, 22 UPS-B, 31–34 racks R01–R04, 41 CRAH-1, 42 CRAH-2, 51 plant; on these the asset's block
  starts at 0. Other unit ids: no reply (a gateway with nothing behind that id; clients time out).
- **Encoding:** int16 / uint16 × scale (e.g. 30.5 °C → 305), uint32 high word first, **0x8000 / 0xFFFF = invalid**
  (bad quality, e.g. a failed sensor or an injected quality fault). Vendors commonly use ×10 scaling and an
  invalid sentinel; the exact choice is ours.
- **Input registers (FC 4)**, telemetry: the full list with labels is `src/points.ts` (also the Tags page).

| Block | Base | Words | Highlights |
|---|---|---|---|
| Site / EPMS | 0 | 23 | heartbeat, **PUE ×1000**, IT / facility / cooling / UPS-loss kW ×10, outdoor and FWS °C, GPU util %, GPUs allocated / installed / throttling, jobs running / pending, training phase, alarm words 1–2, IT and facility kWh (uint32), utility state, generator kW |
| CDU-A / CDU-B | 100 / 200 | 24 | status, TCS supply / return °C, supply setpoint, flow L/min, supply / return bar, DP kPa, pump 1/2 speed % and state, FWS supply / return / flow, valve %, heat kW, approach K, reservoir %, leak, pump kW, alarm word, run hours |
| UPS-A / UPS-B | 300 / 400 | 15 | mode (online / battery / bypass / fault), input / output V, kW, kVA, load %, efficiency, battery SOC / runtime / temperature, frequency, current, alarm word, kWh |
| Racks R01–R04 | 500, 520, 540, 560 | 16 each | status, feed A / B kW, rack kW, inlet / exhaust air °C, manifold supply / return °C and flow, hottest GPU °C, GPU util %, GPUs throttling, leak, budget used %, kWh |
| CRAH-1 / CRAH-2 | 600 / 630 | 11 | status, supply / return air, setpoint, fan %, airflow m³/h, valve %, duty kW, fan kW, RH, alarm word |
| Plant | 700 | 13 | mode (free cooling / hybrid / fault), FWS supply / return / setpoint / flow, compressor %, chiller kW, dry cooler fan % and kW, outdoor °C, heat rejected kW, COP ×100, alarm word |

- **Holding registers (FC 3 / 6 / 16)** at 1000–1008, on every unit: CDU-A / CDU-B supply setpoint, DP setpoint,
  CRAH supply air setpoint, FWS setpoint, **GPU power cap W** (demand response: the EPMS caps the GPUs), CDU-A /
  CDU-B enable, alarm reset. Out-of-range writes → exception 03; writes to telemetry → exception 02.
- **Site alarm word 1 bits:** 0 CDU-A fault, 1 CDU-B fault, 2 TCS supply high, 3 TCS flow low, 4 leak, 5 GPU
  throttle, 6 GPU XID, 7 UPS on battery, 8 UPS fault, 9 utility outage, 10 generator running, 11 chiller trip,
  12 rack inlet high, 13 rack power high, 14 CRAH fault, 15 PUE high. **Word 2:** 0 job failed, 1 CDU pump
  failover, 2 FWS supply high, 3 battery low.

## 4. HTTP faces

### 4.1 dcgm-exporter, port 9400 [C:S1, S2]
`GET /metrics`: Prometheus text exposition 0.0.4, `# HELP` / `# TYPE` per metric, one series per GPU with the
exporter's labels `gpu, UUID, pci_bus_id, device, modelName, Hostname, DCGM_FI_DRIVER_VERSION`. In the field each
tray runs its own exporter; `GET /node/<host>/metrics` is that exporter, `/metrics` serves the whole pod.
Fields: `DCGM_FI_DEV_SM_CLOCK`, `_MEM_CLOCK`, `_MEMORY_TEMP`, `_GPU_TEMP`, `_POWER_USAGE`, `_POWER_MGMT_LIMIT`,
`_TOTAL_ENERGY_CONSUMPTION` (mJ, counter), `_PCIE_REPLAY_COUNTER`, `_GPU_UTIL`, `_MEM_COPY_UTIL`, `_FB_FREE`,
`_FB_USED` (MiB), `_XID_ERRORS` (last XID), `_CLOCKS_EVENT_REASONS` (bitmask; replaces the deprecated
`_CLOCK_THROTTLE_REASONS` [C:S2]), `DCGM_FI_PROF_GR_ENGINE_ACTIVE`, `_PIPE_TENSOR_ACTIVE`, `_DRAM_ACTIVE`.
Clocks event reason bits follow nvml.h: 0x1 GPU idle, **0x4 SW power cap** [C:S2], 0x8 HW slowdown, 0x20 SW
thermal slowdown, 0x40 HW thermal slowdown [U: from nvml.h, not re-read this pass]. A GPU that fell off the bus
(XID 79) disappears from its exporter, as on a real node.

### 4.2 Prometheus HTTP API, port 9090
`GET|POST /api/v1/query` (instant), `/api/v1/labels`, `/api/v1/label/<name>/values`, `/api/v1/targets`,
`/-/healthy`, `/-/ready`. Response envelope, `resultType: vector`, string sample values and `bad_data` errors as
in Prometheus. Scrape targets: the 72 exporters (`job="dcgm-exporter"`, `instance="<host>:9400"`, plus a
`rack` target label, as relabelling adds on real sites) and a Slurm exporter (`job="slurm"`: `slurm_queue_running`,
`slurm_queue_pending`, `slurm_nodes_alloc|idle|drain|down`, `slurm_gpus_alloc|idle|total|utilization`, the names of
the common prometheus-slurm-exporter [U: exact set varies by exporter]).
**PromQL subset [DESIGN]:** selectors with `= != =~ !~` (including `{__name__=~"a|b"}`), `sum / avg / min / max /
count [by|without (…)]`, `topk / bottomk`. Range vectors, functions and binary operators answer `bad_data`.
`time=` takes Unix seconds or RFC 3339 and only stamps the answer (values are always current); anything else is `bad_data`.
An expression that runs over 250 ms (a catastrophic regular expression) answers 503 `timeout`.

### 4.3 Redfish, port 80 [C:S6 for the CDU model; DESIGN for the aggregator]
HTTP without auth (real BMCs: HTTPS + sessions; noted as a gap). One aggregator for the pod:
`/redfish/v1` → `Systems/<host>` (+ `Processors/CPU_0..1, GPU_0..3`), `Chassis/Rack_R0n` (+ `EnvironmentMetrics`),
`Chassis/<host>` (+ `EnvironmentMetrics`, legacy `Thermal` with GPU and coolant temperatures, legacy `Power`),
`ThermalEquipment/CDUs/<1|2>` (`CoolingUnit`: `EquipmentType CDU`, `Coolant`, `PumpRedundancy`, `LeakDetection`)
with `Pumps/<n>` (`PumpSpeedPercent`) and `SecondaryCoolantConnectors/1` (supply / return °C, flow L/min, ΔP kPa).
Errors use the `Base.1.18.ResourceNotFound` message shape.

### 4.4 slurmrestd, port 6820
`/slurm/v0.0.41/jobs | nodes | ping | diag` (v0.0.40 and v0.0.42 paths answer the same), Slurm 24.11 `meta`,
host lists in Slurm's compressed form (`r01-ct[01-18],…`), `tres_alloc_str` with `gres/gpu=…`, node states
`ALLOCATED / IDLE / DRAIN`. With the `slurmRequireToken` setting, requests without `X-SLURM-USER-TOKEN` get 401.

## 5. Behaviour and fault scenarios (src/model.ts)

| Scenario | What a monitoring system sees |
|---|---|
| CDU-A duty pump fails | pump 1 state 3, CDU-A flow → 0 for ~6 s, CDU-B pump to 100 %, standby pump starts, `CDUA_PUMP_FAIL` + `CDU_PUMP_FAILOVER`, small TCS temperature blip |
| CDU-A lost (both pumps) | loop flow ~65 % of design, ΔT across the racks widens, GPU temperatures climb, clocks event reason 0x20, `TCS_FLOW_LOW`, `GPU_THROTTLE` |
| Leak at CDU-B | leak bit, reservoir level falls, CDU auto-isolates after 5 s, CDU-A carries the loop alone |
| Clogged cold plates (r02-ct07) | only that tray's 4 GPUs pass 85 °C and throttle; the rack average hardly moves (why per-GPU telemetry matters) |
| GPU falls off the bus (XID 79) | the GPU vanishes from DCGM, Redfish shows it Critical / UnavailableOffline, the Slurm job ends NODE_FAIL and requeues, the training racks idle ~4 min (≈300 kW load drop) then restart |
| Utility outage | UPS mode battery, SOC falls, generator on load after 15 s, chiller / dry coolers stop until then, facility water warms |
| Heat wave + chiller trip | outdoor +10 K, plant mode fault, FWS supply drifts up, CDU approach eats into the setpoint, CRAH supply air rises |
| Demand response (GPU cap 800 W, holding register 1005) | GPU power ≤ cap, clocks event reason 0x4, IT kW −25 %, PUE rises slightly |
| CRAH-1 fails / UPS-A fails | CRAH-2 to high fan, inlets +1 K / all racks on feed B, UPS-B at full IT load, `UPS_FAULT` |
| Checkpoint now | 216 GPUs drop to ~7 % for 90 s and step back: the AI load step on the UPS and generator |
| Network flap | every port drops / refuses on a 10 s / 5 s cycle with latency |

Numbers used (all **[U]** unless marked): B200 in GB200 1200 W max, ~140 W idle; 186 GB HBM3e per GPU (13.4 TB /
72 [C:S4]); GPU thermal resistance ~0.036 K/W to the coolant; slowdown at 85 °C, HW slowdown near 90 °C;
PG25 secondary loop, 30 °C supply, 170 L/min per rack (≈1.4 L/min/kW), ~85 % of rack heat to liquid;
CDU 600 kW / 450 L/min each; UPS 1000 kW each, 2N, 100 kWh battery; PUE ~1.15–1.25.

## 6. Sources
| Id | Source |
|---|---|
| S1 | NVIDIA, DCGM Exporter docs and example output (labels `gpu`, `UUID`, `device`, `Hostname`): https://docs.nvidia.com/datacenter/cloud-native/gpu-telemetry/latest/dcgm-exporter.html, https://docs.nvidia.com/datacenter/dcgm/latest/reference/dcgm-exporter-metrics.html |
| S2 | NVIDIA, DCGM field identifiers and constants (`DCGM_FI_DEV_CLOCKS_EVENT_REASONS` field 112, SW_POWER_CAP 0x4, `DCGM_FI_DEV_XID_ERRORS` field 230): https://docs.nvidia.com/datacenter/dcgm/latest/dcgm-api/dcgm-api-field-ids.html, https://docs.nvidia.com/datacenter/dcgm/latest/dcgm-api/dcgm-api-field-constants.html |
| S3 | Supermicro GB200 NVL72 SuperCluster datasheet (8 × 1U 33 kW power shelves, 132 kW, in-rack CDU 250 kW): https://www.supermicro.com/datasheet/datasheet_SuperCluster_GB200_NVL72.pdf |
| S4 | NVIDIA GB200 NVL72 product page; GIGABYTE GB200 NVL72 (18 compute trays, in-rack CDU 200 kW at 4 °C approach): https://www.nvidia.com/en-us/data-center/gb200-nvl72/, https://www.gigabyte.com/Enterprise/GIGAPOD-Pod-Scale/AI-DLC-POD_NVIDIA-GB200-NVL72 |
| S5 | LiquidStack CDU-1MW datasheet (Modbus TCP/IP, RESTful API, BACnet IP, SNMP; TCS and FWS sensors): https://elibrary.tranetechnologies.com/public/commercial-hvac/Literature/Sales/CDU-SLB001-EN_04202026.pdf |
| S6 | DMTF, Redfish for Cooling Units v1.0 (liquid cooling in release 2023.1; CDU supply / return flow, temperature, pressure): https://www.dmtf.org/sites/default/files/Redfish_for_Cooling_Units_v1.0.pdf |
| S7 | Vertiv CoolChip CDU 100 / CDU 121 operation manuals (Modbus register table and BACnet object list appendices; addresses not read): https://www.vertiv.com/4a18ff/globalassets/shared/vertiv-coolchip-cdu100-operation-and-maintenance-manual-sl-71338.pdf |
| S8 | Raritan PDU Modbus guide (rack PDUs with Modbus TCP and environmental sensors): https://cdn1.raritan.com/download/pdu-g4/4.4.0/PDU_Modbus_4.4.0_52884.pdf |

**Next to read:** a real CDU register table (Vertiv CDU 121 Appendix G) to replace our map's layout with a vendor's,
and a live dcgm-exporter scrape of a Blackwell node (label set and clock values change between versions).
