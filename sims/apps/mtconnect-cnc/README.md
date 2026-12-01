# mtconnect-cnc: MTConnect CNC simulator

One CNC machine per container, served as an MTConnect agent that a client (Fuuz gateway, Kepware,
MTConnect.NET, a dashboard polling `/current`) reads as it would read the real machine.
Research behind every id, type and alarm: [PROTOCOL.md](PROTOCOL.md). Plan: ../../PLAN.md §4.3.

| Preset | Machine | Agent | Port | Schema |
|---|---|---|---|---|
| `fanuc-0i-tf-lathe` | FANUC 0i-TF Plus 2-axis lathe | cppagent 2.8 + our FOCAS-style SHDR adapter | 5000 | 2.0 |
| `fanuc-robodrill-31i` | FANUC ROBODRILL (31i-B), A-axis index table | cppagent 2.8 | 5000 | 2.0 |
| `haas-vf2-ngc` | Haas VF-2, Next Generation Control | Haas-style Node agent | 8082 | 1.2 |
| `haas-st20-ngc` | Haas ST-20 lathe, NGC | Haas-style Node agent | 8082 | 1.2 |
| `mori-nhx5000` | Mori Seiki NHX 5000 horizontal, MAPPS | cppagent 2.8 | 5000 | 1.3 |
| `mori-nlx2500` | Mori Seiki NLX 2500 lathe, MAPPS | cppagent 2.8 | 5000 | 1.3 |

Compose runs four by default (PLAN §5): `cnc-fanuc-lathe` 172.30.0.21 (host 5021, UI 7021),
`cnc-haas-vf2` .22 (5022, 7022), `cnc-haas-st20` .23 (5023, 7023), `cnc-mori-nhx5000` .24 (5024, 7024).

## How it is put together

```
 core tags / alarms / faults ─▶ feed ─┬─▶ SHDR adapter 127.0.0.1:7878 ─▶ mtcagent 127.0.0.1:5099 ─┐
                                      └─▶ Node agent (Haas presets, and fallback) ─────────────────┤
                                                    HTTP front :5000 / :8082 (faults, clients, log) ◀┘
```

- **FANUC and Mori**: the official agent (`mtconnect/agent:2.8.0.6`, Apache-2.0, copied into the
  image) does all of MTConnect (buffer, sequences, streaming, XPath, JSON). We generate its
  `agent.cfg` and `Devices.xml` from the config and feed it SHDR. FANUC CNCs never host an agent
  themselves (a PC runs adapter + agent), so this is the realistic shape.
- **Haas**: the NGC's built-in agent is not cppagent, so a small Node agent reproduces it from the
  real VF-4 probe: `sender="NGC"`, header `version="1.2.0.1.2"`, `bufferSize="333"`, device
  `dev1` / name = model / uuid `000`, Haas' own component element names (`Contourcontrol`,
  `Linearrotary`, `Pathposition`…) and ids (`rstat`, `mode`, `ncprog`, `m30c1`, `sspeed`,
  `xyzact`, `mcond`, `aalarms`), a `<Source>` on every data item, no Path / Linear / Door.
- **Fallback**: without the cppagent binary (running natively on Windows), FANUC and Mori presets
  are served by the Node agent with standard headers. The Device page's log says so.

## The machine model
- The core's state model (Running, Idle, Setup, FeedHold, Alarm) drives generators: positions,
  spindle speed × override, loads, part count (counter while running), program / block / line,
  tool, door, chuck, feed.
- Tags with an `address.role`: `availability`, `estop` (TRIGGERED on a notRunning fault or an
  E-stop alarm), `execution` (STOPPED while stopped / E-stop; FANUC and MAPPS report hold as
  INTERRUPTED, Haas as FEED_HOLD), `alarmText` (Haas `aalarms`: `1.108 X AXIS SERVO OVERLOAD`, or `OK`).
- **Alarms → Conditions**: catalog and limit alarms carry `condition` (the CONDITION tag) and
  `level`; FANUC uses `nativeCodeFormat: bareNumber` (`OT0500` → `500`, as the reference FOCAS
  adapter does), Haas and MAPPS send the code as is. A FAULT alarm holds the machine in `Alarm`
  (execution STOPPED) until it clears, then `Idle`.

## Faults as a client sees them
| Core fault | MTConnect effect |
|---|---|
| powerOff | agent port closed; cppagent stopped; power on = new `instanceId` |
| commLoss / flap | adapter link drops: the agent answers, every item `UNAVAILABLE` (instanceId kept) |
| refuse | new HTTP connections reset |
| latency | every reply delayed |
| protocolError | HTTP 500 with an `MTConnectError` `INTERNAL_ERROR` |
| notRunning | EMERGENCY_STOP `TRIGGERED`, execution `STOPPED` |
| rename / identity / tag / settings change | new Devices.xml, agent restart, new `instanceId` |

Scenarios per preset: servo overload, E-stop, feed hold, adapter drop, power cycle, slow agent
(+ over travel and spindle overload on FANUC, ATC arm error on Mori).

## Settings (Device page → Protocol settings)
`agentBackend`, `port`, `schemaVersion`, `sender`, `headerVersion` and `bufferSize` (Node agent),
`streaming` (`refuse` closes `interval=` requests: what one field report says the Haas does),
`disableAgentDevice` (cppagent), `nativeCodeFormat`, `defaultCondition`, `alarmTextIdle`,
`alarmState`, `recoverState`, `executionWhenStopped`, `extensionNamespace` and `components`
(the component tree, edited as JSON).

## Run
```
node src/main.mjs                                     # preset fanuc-0i-tf-lathe; UI :8080, agent :5000 (Node fallback here)
PRESET=haas-vf2-ngc PROTOCOL_PORT=8082 node src/main.mjs
curl http://localhost:8082/VF-2/current
npm test                                              # 20 tests; the 2 cppagent ones need the image (below)
docker build -f apps/mtconnect-cnc/Dockerfile -t plant-sim/mtconnect-cnc:0.1.0 .   # from sims/
```

## Connecting to Fuuz
Fuuz has no MTConnect driver. [fuuz/](fuuz/README.md) is an installable package that polls the agents
with the gateway's HTTP Client driver (edge flow, every 5 s), posts each machine's snapshot into a device
subscription on the gateway's HTTP Server, and includes an example backend flow that listens to them.
Install it with `node apps/mtconnect-cnc/fuuz/install.mjs --apply` (or `--emit <dir>` for the API Explorer).

## Known differences from real machines
- cppagent's header `version` is its own build (`2.8.0.6`) whatever `SchemaVersion` is set, and it
  adds an Agent device (FANUC preset; hidden for MAPPS with `disableAgentDevice`) and
  `ASSET_CHANGED` / `ASSET_REMOVED` items. The generated `agent.cfg` declares the `x:` prefix
  (`DevicesNamespaces` / `StreamsNamespaces`), so both agents publish `<x:Coolant>`.
- Schema conformance (sims/conformance/mtconnect): documents validate against the official XSDs except
  where we copy a vendor on purpose: the Haas NGC's own component names, Description attributes,
  `assetBufferSize="0"` and its STATION / DPRINT / WORK_OFFSET / MATERIAL / EVENT-category
  PATH_FEEDRATE items (captured probe), MAPPS `x:` items (DMG MORI's extension schema is not public),
  MAPPS `PROGRAM`/`MAIN` and `manufacturer="DMG MORI"` (1.4+/1.5+ in a 1.3 document). MAPPS dry run
  is `x:DRY_RUN` and its program line `LINE`, as 1.3 and DMG MORI's sheet have them.
- Haas `/current` values (rstat vocabulary, `mcond` nativeCode form, `m30c1` text) are not from a
  capture yet; standard EXECUTION values are used. Haas streaming is allowed by default.
- MAPPS ids follow DMG MORI's sheet and a vendor-style Devices.xml whose provenance is unproven; the
  `x:` namespace URN is ours. Alarm texts marked "illustrative" are plausible, not captured.
- No CuttingTool assets (none of these vendors is known to publish them); `/assets` is empty.
- The Node agent serves XML only (`format=json` is ignored), and supports the XPath forms clients
  use (`//DataItem[@type="X"]`, `//Controller//DataItem[@category="CONDITION"]`, `|`), not all of XPath.
