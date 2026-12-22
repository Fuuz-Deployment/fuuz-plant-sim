# Fuuz packages for the simulators

Each simulator that connects to Fuuz through a native gateway driver has its own Fuuz package. Install a package in
any tenant whose device gateway (id `sims-gateway`) can reach that simulator, and the gateway starts reading it, with no
other setup. The simulators run on the user's computer in the fuuz-sim app; the gateway runs in Docker next to them and
reaches each one at `host.docker.internal:<its host port>`, and each EtherNet/IP PLC at its own fixed address on
the computer (198.18.0.31 or 198.18.0.92, port 44818). MQTT devices go to the shared broker, `mqtt-broker:1883`, on
the gateway's `plant-floor` network (the simulators publish to it at `mqtt://localhost:1883`).

| Package | Simulator | Device (driver) | Subscriptions |
|---|---|---|---|
| `simsFoodPlant`: Plant Sim OPC UA Food Plant | [opcua-food-plant](https://github.com/Fuuz-Deployment/factory-sim-opc-ua-food-plant) | `simsFoodPlantOpcua` (opcuaClient) | 11 nodes |
| `simsMes`: Plant Sim OPC UA MES | [opcua-mes](https://github.com/Fuuz-Deployment/factory-sim-opc-ua-mes) | `simsMesOpcua` (opcuaClient) | 12 nodes |
| `simsLogix`: Plant Sim ControlLogix EtherNet-IP | [enip-logix](https://github.com/Fuuz-Deployment/factory-sim-controllogix-ethernet-ip) | `simsLogixL83e` (ethernetIpPlc, 198.18.0.31) | 8 tags |
| `simsRobot`: Plant Sim FANUC Robot (Modbus TCP) | [modbus-fanuc-robot](https://github.com/Fuuz-Deployment/factory-sim-fanuc-robot-modbus-tcp) | `simsRobotModbus` (modbusTCP) | 6 register blocks |
| `simsMqtt`: Plant Sim MQTT Factory | [mqtt-factory](https://github.com/Fuuz-Deployment/factory-sim-mqtt-factory) | `simsMqttFactory` (mqttClient) | 2 topics (UNS, Sparkplug B) |
| `simsAerospace`: Plant Sim Aerospace Plant | [opcua-aerospace](https://github.com/Fuuz-Deployment/factory-sim-aerospace-plant) | `simsAerospaceOpcua` (opcuaClient) | 18 nodes |
| `simsCheese`: Plant Sim Cheese Plant | [enip-cheese](https://github.com/Fuuz-Deployment/factory-sim-cheese-plant) | `simsCheeseLogix` (ethernetIpPlc, 198.18.0.92) | 18 tags |
| `simsDistillery`: Plant Sim Distillery | [modbus-distillery](https://github.com/Fuuz-Deployment/factory-sim-distillery) | `simsDistilleryModbus` (modbusTCP) | 8 register blocks |
| `simsAutoPlant`: Plant Sim Auto Assembly Plant | [mqtt-auto-plant](https://github.com/Fuuz-Deployment/factory-sim-auto-assembly-plant) | `simsAutoPlantMqtt` (mqttClient, broker `mqtt-broker`) | 2 topics (UNS, Sparkplug B) |
| `simsAmr`: Plant Sim AMR Fleet | [mqtt-amr-fleet](https://github.com/Fuuz-Deployment/factory-sim-amr-fleet) | `simsAmrFleetMqtt` (mqttClient, broker `mqtt-broker`) + `simsAmrFleetRest` (HTTPClient, mission requests via flow `simsAmrMissionRequest`) | 5 topics (VDA 5050 state, visualization, connection, factsheet; fleet manager) |
| `simsBms`: Plant Sim Building Management | [bms-building](https://github.com/Fuuz-Deployment/factory-sim-building-management) | `simsBmsModbus` (modbusTCP, host.docker.internal:5611) | 11 register blocks (building, AHU-1, AHU-2, zones ×2, plant, lighting, meters, status, setpoints, commands) |
| `simsTorque`: Plant Sim Torque Station (Open Protocol) | [openprotocol-torque](https://github.com/Fuuz-Deployment/factory-sim-torque-station-open-protocol) | `simsTorqueSt10` (tcpSocket, host.docker.internal:4545) + Edge flows `simsTorqueOpenProtocol` (session) and `simsTorqueKeepAlive`, bound to the gateway; flow `simsTorqueCommand` | 1 (tightening results, MID 0061) |
| `simsOmron`: Plant Sim Omron Flow Wrapper | [omron-nx](https://github.com/Fuuz-Deployment/factory-sim-omron-flow-wrapper) | `simsOmronNx102Modbus` and `simsOmronCp2eModbus` (modbusTCP, host.docker.internal:5545 / :5546) + `simsOmronNx102Opcua` (opcuaClient, anonymous) | 3 + 3 register blocks (status, set points, bits), 4 nodes (alarm text and code, mode, error status) |
| `simsCoilLine`: Plant Sim Coil Line | [coil-line](https://github.com/Fuuz-Deployment/factory-sim-coil-line) | `simsCoilLine` (opcuaClient, host.docker.internal:4850) | 24 nodes (RF01, RF02, CTL01, SL01) |
| `simsEcoat`: Plant Sim E-coat Line | [ecoat-line](https://github.com/Fuuz-Deployment/factory-sim-e-coat-line) | `simsEcoatLine` (opcuaClient, host.docker.internal:4870) | 24 nodes (dip line, tanks, hoists, cure oven) |
| `simsScale`: Plant Sim Weigh Scale | [weigh-scale](../apps/weigh-scale) | `simsScaleRest` (HTTPClient, host.docker.internal:7141) + Edge flow `simsScalePoll` into `simsScaleIngestServer` (HTTPServer :5744); write-back flow `simsScaleWrite` (settings, tare, zero; confirmed by read-back) | 1 (scale snapshot, `/scale/snapshot`) |
| `simsEngine<Plant>`: Plant Sim Engine Aerospace Structures, Food and Beverage, Metal Fabrication, Injection Moulding, Steel Mini-mill, Steel Coil Processing | the plant-sim engine on this computer ([sim/](../../sim), or the fuuz-sim executable), running that plant type at size S | `simsEngine<Plant>` (opcuaClient, `host.docker.internal:4850`) | 16 to 28 nodes: per machine its state, good and scrap counts and first process value |

The engine packages are one per shipped plant type because the engine serves one plant at a time: install the one
for the plant you run (a subscription to a plant that isn't running would only report BadNodeIdUnknown). The engine
runs on the host like every simulator, so the device uses `host.docker.internal`; the shared gateway compose maps
that name on Linux, and Docker Desktop resolves it already. The nodes come from the repo's profiles
([tools/fuuz-wire-engine.mjs](../tools/fuuz-wire-engine.mjs)); after a profile change, run
`node tools/fuuz-wire-engine.mjs --write-packages` (`native/test/engine.test.mjs` fails until the entries match). Custom plants built with fuuz-sim are not covered
by a package.

Where the simulators and the Docker engine run matters. With Docker Desktop (Windows or macOS) and the simulators on the
same computer, `host.docker.internal` reaches them. On Linux, `host-gateway` is the Docker host, so run them there. A
Docker engine installed inside WSL (no Docker Desktop) is a Linux host of its own: `host-gateway` is the WSL VM, not
Windows, so either run the Linux build of fuuz-sim inside WSL, or point `host.docker.internal` at Windows
(`172.x.x.1` of the WSL switch) and allow the simulators' ports (the engine's 4850) in Windows Firewall from that subnet. Machines start Idle for a
random 0 to 10 minutes after a plant is applied, so a fresh dashboard can show no movement at first.

`node tools/engine-e2e.mjs --exe <fuuz-sim> [--cycles 3]` installs, tests and uninstalls the engine several times: a
fresh home each cycle, every plant applied, every node of its package read twice from a container set up like the
shared gateway (`plant-floor`, its DNS, its `extra_hosts`, the packages' own endpoint), then the process stopped, its
ports free and its home deleted. `--no-docker` reads from this computer instead; `--host-ip` overrides `host-gateway`.

The coil and e-coat packages are separate from the MES wiring of the same servers (`plantSimOpcua` / `ecoatSimOpcua`,
subscriptions `ps.*`), which they don't touch. The ZPL printer has no package of its own: its Connect page installs
Plant Sim Labels ([labels/](labels/)), and learners create the printer device.

The MTConnect CNCs have their own package with flows, because Fuuz has no MTConnect driver. See
[apps/mtconnect-cnc/fuuz](../apps/mtconnect-cnc/fuuz/README.md). The AI data center pod also has its own package (`simsAidc`:
its Modbus TCP EPMS gateway plus an edge flow polling Prometheus for the GPUs), see
[apps/ai-datacenter/fuuz](../apps/ai-datacenter/fuuz/README.md). The plant historian has two: `simsHistorian`
([apps/historian/fuuz](../apps/historian/fuuz/README.md), reading and writing history) and `simsEdgeAgg`
([apps/historian/fuuz-edge](../apps/historian/fuuz-edge/README.md)). In `simsEdgeAgg`, an edge flow aggregates the
historian's 10 Hz raw data every 5 minutes and stores only the aggregates in Fuuz, in the `SimsEdgeAggregate` data
model the package ships.

Each package holds the device, its link to `sims-gateway` and its subscriptions. These packages have no flows, so
they need no module. The data appears on the subscriptions' topics; in Fuuz, watch it in **Event Explorer**, or
listen to it from any flow with a Device Subscription node.

## Prerequisites in the target tenant
- A device gateway with id **`sims-gateway`** (the suite's `gateway.compose.yml`, [../install/README.md](../install/README.md)). A gateway registers itself when you
  pair it, so it can't ship in a package. The packages' linter options therefore ignore the gateway dependency checks
  (`MissingModelDependency` and `MissingDataDependency`), and every other check stays on. To test in a second tenant,
  pair [../apps/mtconnect-cnc/fuuz/test-gateway](../apps/mtconnect-cnc/fuuz/test-gateway/docker-compose.yml).
- The simulator running on the gateway's computer (the fuuz-sim app, or its source). The ethernetIpPlc driver takes
  an IP and a slot, no host name or port (it always dials 44818), so each PLC has a fixed address of its own on that
  computer: the Logix devices name 198.18.0.31, the cheese plant's 198.18.0.92. Those addresses have to exist there
  ([../install/README.md](../install/README.md), "The EtherNet/IP PLCs have fixed IP addresses of their own").

## Install
In the target tenant, open **Fuuz Packages → Manual Installation**, then drop the package's `.fuuz` file into
**Install From File**.

## Build (in the tenant the records live in)
The records come from `tools/fuuz-wire.mjs --apply` (or its `--emit` documents), which creates them with stable ids.
Then:

```powershell
node package.mjs                       # writes dist/packages.json and lists each package
node package.mjs --emit ./out          # create-packages.graphql + .variables.json for the API Explorer
```

1. Run `create-packages` in the tenant's API Explorer. It creates every package definition, version and selection.
2. For each package, open **Package Definitions → (package) → Package Definition Versions → Edit**, run the linter
   (it should report no warnings or errors), then **Download as .fuuz File**. This locks the version, so bump
   `version` in [packages.json](packages.json) for the next change.
3. Download the exported file from the version's **Exported File** column.

**Package names must not contain `/`.** The export names its file `<name>@<version>.fuuz`, and a `/` breaks that
path: "An error occurred while exporting the package file", and nothing is exported. That's why the Logix package is
"ControlLogix EtherNet-IP", not "(EtherNet/IP)".

To change what a package selects, edit `packages.json`. The subscription keys are the suffixes of the ids
`fuuz-wire.mjs` creates (`sims.<device>.<key>`).

## What each package installs

- The device, its link to `sims-gateway` and its subscriptions (which publish every scan).
- A live dashboard with three tabs (Dashboard, Native, Event Console): screen, route and module, plus the shared
  `simsDeviceDashboard` render flow and the Native tab's flows (`simsNativeSeed` and `<device>Live`), all in module
  `simsShared` or the package's own. See [dashboards/](dashboards/README.md) and [native/](native/).
- The shared **Plant Simulators** role, its policy group and policy. Every package ships the same records with
  the same ids, and the role's menu links every dashboard. After installing, assign yourself the role
  (Access Control → Users) and switch to it.

The four factory packages are 1.0.0, exported 2026-11-29 (`Plant Sim Aerospace Plant@1.0.0.fuuz`, `Plant Sim Cheese
Plant@1.0.0.fuuz`, `Plant Sim Distillery@1.0.0.fuuz`, `Plant Sim Auto Assembly Plant@1.0.0.fuuz`), each linter clean.
Their devices and subscriptions come from `tools/fuuz-wire-factories.mjs`; build them with
`node package.mjs --only simsAerospace,simsCheese,simsDistillery,simsAutoPlant --emit ./out`.

**Installer note per factory package** (see the known issue below): Aerospace shares `nodeValues` with Food Plant and MES,
Cheese shares `tagValues` with Logix, Distillery shares `modbusValues` with Robot and the AI pod, Auto Plant and AMR Fleet share
`mqttTopics` with MQTT Factory. In a tenant that already has any of those, install the package and then create its
subscriptions with `createDeviceSubscription` (`node ../tools/fuuz-wire.mjs --only <device> --emit <dir>`).

## Another gateway id

A gateway's id is fixed when it is paired, so a tenant whose gateway is not `sims-gateway` needs the packages
rebuilt for its id. Three tools, all in this folder:

| Tool | What it does |
|---|---|
| `gateway.mjs` | `SIMS_GATEWAY=<id>` makes every build that reads its `config.json` through it (Labels, Historian, S/4HANA; Bootcamp 301 keeps its own copy) and the Bootcamp course text name that gateway. Unset, nothing changes. |
| `lib/canvas-page.mjs` | A canvas screen that shows one HTML page in a frame and lets it call an API flow through a hidden bridge (Text input, Flow Button with its inline flow, reply field), styled with the dashboards' shared-ui kit. Used by Label Designs (and, as a copy, the Bootcamp 301 screens), because build.mfgx does not run React sandbox screens. |
| `retarget-gateway.mjs` | Copies exported `.fuuz` files with `sims-gateway` (and the older `plant-sim-gateway` and `sims-logix-gateway`) replaced by the new id. Same name and version, so later upgrades apply. `--drop-models` leaves out records another package already installed. |
| `tenant-emit.mjs` | For packages with no `.fuuz` export yet: one GraphQL document per build (`<name>.graphql` + `.variables.json`) to run in the tenant's API Explorer, plus `<name>.datamodels.json` for the MCP data model tool. Keep its output outside the repository: device headers carry the simulators' passwords. |

```powershell
node retarget-gateway.mjs --gateway bootcamp-gw --out <dir> "<path>/Plant Sim OPC UA MES@1.3.1.fuuz"
$env:SIMS_GATEWAY = 'bootcamp-gw'; node tenant-emit.mjs --out <dir> labels/build.mjs ../apps/historian/fuuz/build.mjs ../apps/sap-s4hana/fuuz/build.mjs <fuuz-bootcamp-301>/build.mjs
```

Used for bootcamp301Sandbox (gateway `bootcamp-gw`) on 2026-12-03; see the install record in
[fuuz-bootcamp-301](https://github.com/Fuuz-Deployment/fuuz-bootcamp-301#installed-in-bootcamp301sandbox-2026-12-03).

**Bootcamp 301** (courses, slide deck, Slides screen) moved to its own private repository,
[Fuuz-Deployment/fuuz-bootcamp-301](https://github.com/Fuuz-Deployment/fuuz-bootcamp-301), on 2026-12-04, with its history. It still builds against the
simulators here: its tests read this repository's `sims/` (set `SIMS_DIR`, or check it out next to this one), so a
renamed device, flow or package here shows up in its tests. A change to `gateway.mjs`, `lib/canvas-page.mjs` or the
dashboards' kit belongs in its copies too.

**Known issue there:** after Food Plant had installed the shared Plant Simulators access records, every later package
failed updating them: "Cannot query field \"newDate\" on type \"AccessControlPolicy_CustomFieldsNode\"". The schema lists
a custom field `newDate` on AccessControlPolicy that has no DataModelCustomField record. The other packages were
installed with `--drop-models AccessControlPolicy,AccessControlPolicyGroup,AccessControlPolicyGroupAccessControlPolicy,Role,RoleAccessControlPolicyGroup`
(the records are identical in every package). Report it to Fuuz.

## Known issue: the installer rejects a second package with the same subscription type (worked around since 2026-12-12)

`DeviceSubscriptionWhereUniqueInput` lists `deviceSubscriptionTypeId` as a unique key on its own (with `id`,
`name` and `fullyQualifiedTopicName`). It can't be meant literally: every OPC UA subscription in a tenant has
type `nodeValues`. The database doesn't enforce it, but the package installer does: it refuses a package
whose subscriptions share a type with subscriptions already in the tenant, "Cannot create DeviceSubscription
data: *n* documents have conflicting unique fields", *n* being how many already exist. In mesIsa88Development,
MES 1.0.0 failed this way after Food Plant had installed (both `nodeValues`); in mesCourseBundleTest (2026-12-12)
Siemens S7 1.1.2 failed after Food Plant 1.3.2 with *n* = 11, Food Plant's 11 subscriptions. It applies to every
driver: a Logix package fails the same way in a tenant that already has PLC tag subscriptions. Ids and names are
unique across every simulator package, `apps/<id>/*.fuuz` (checked 2026-12-12); the type is required, so a package can't
avoid the clash with its subscriptions as records. It still needs a platform fix (report to Fuuz). The installer
also leaves an errored install's Route, Device and DeviceGatewayDevice behind.

**The packages work around it** (every simulator package from these versions on: Food Plant, MES,
FANUC Robot, MQTT Factory 1.3.3; ControlLogix 1.3.2; Aerospace, Cheese, Distillery, Auto Assembly, Energy,
Siemens S7 1.1.3; AMR Fleet, MTConnect CNCs 1.2.4; AI Data Center, i3X Packaging 1.1.4; Building Management, Omron
1.0.2; Torque, Coil Line, E-coat Line 1.0.1). [`subscriptions-via-flow.mjs`](subscriptions-via-flow.mjs) rewrites an
export: it drops the DeviceSubscription records and adds a Document flow, `<package id>Subscriptions`, in the
package's module. The flow fires on a Create or Update of one of the package's DeviceGatewayDevice links and
creates whichever of the package's subscriptions don't exist yet, with the same ids and fields, through
`createDeviceSubscription` (which has no such check). The paired gateway updates a link's status each time it
reports on the device, so the subscriptions appear within about a minute of installing with the gateway running,
or as soon as the gateway is paired. The install itself creates the link too, but a flow installed in the same
package isn't listening yet at that moment (2-3 s later), so don't count on that event. Tested in
mesCourseBundleTest on 2026-12-12: S7 1.1.3 installed `completed` next to Food Plant and ControlLogix and got all
24 subscriptions on its link's next update; an upgrade from a version that shipped the subscriptions as records
kept them.

After exporting a new version from the Package Builder, run it through the script before committing it:

```
node fuuz/subscriptions-via-flow.mjs --out <dir> --bump 1.2.3 "<export>.fuuz"   # or --bump patch|minor
```

Subscriptions are no longer package records, so uninstalling a package leaves them: delete them first, or the
gateway link can't be removed. A subscription you delete by hand comes back at the gateway's next status report;
deactivate the flow to stop that.

Older exports (before the versions above) need the manual workaround, used for every package in mesIsa88Development on 2026-11-29:
1. Install the package. It creates the Device and DeviceGatewayDevice, then fails on the subscriptions.
2. Create the package's subscriptions with `createDeviceSubscription(payload: [{create: {...}}])`, with the same ids and fields
   as the source tenant, but leave out `fullyQualifiedTopicName`: the platform builds it with the target tenant's id.
   The gateway link must already exist (step 1), because the topic name is built from it.
3. Install the package again. Existing records go through the installer's update path, which doesn't make the
   uniqueness check, so the rest (flow, screens, routes, role and policies) installs and the stage reaches `completed`.

## Releases 2026-12-05 (exported from mesIsa95, each linter clean)

New packages, 1.0.0 each: Torque Station (Open Protocol), Omron Flow Wrapper, Coil Line and E-coat Line. Each ships a
live three-tab dashboard (route `simsTorqueDashboard`, `simsOmronDashboard`, `simsCoilLineDashboard`,
`simsEcoatDashboard`). All four streamed live in mesIsa95 before export. `package.mjs` now also selects
`DeviceGatewayDataFlow` (a package's `edgeFlows`), so the torque package binds its Edge flows to `sims-gateway`.

They were built without the MCP server, from a signed-in tab: `tools/tenant-plan.mjs --devices <ids> --out <dir>`
writes a plan (devices, subscriptions, flows, screens, role menu), `tools/serve-cors.mjs <dir>` serves it on
127.0.0.1, and `tools/tenant-run.js` (`runPlan(url, { gq })`) applies it in the page, creating only what's missing.

All four were installed in bootcamp301Sandbox (build.mfgx, gateway `bootcamp-gw`) the same day, retargeted with
`retarget-gateway.mjs --gateway bootcamp-gw --drop-models <the five access models>`. Each needed the subscription
workaround below: devices, links and subscriptions created first (from `tools/fuuz-wire.mjs --emit --gateway
bootcamp-gw`; Omron from `--only simsOmronNx102Modbus,simsOmronNx102Opcua,simsOmronCp2eModbus`), then installed to
`completed`. The gateway needed the TCPClient driver installed by hand, and a restart after each install. All four
dashboards stream live there: torque 17 of 17, coil and e-coat 24 of 24, Omron 37 of 37.

**Omron 1.0.1** fixes two bugs found during that install:
- The machine state showed `Running,#2e7d32`. The derive mapped the code and the widget mapped it again.
- The four interlock lamps showed No data. The coils barely change, so they rely on the starting-value read, and
  `modbusReadCoil` answers with `coilValues`, a key the seed didn't read.

It ships the shared render and seed flows with the coil fix. It was pushed to mesIsa95 through a signed-in tab
(`tenant-plan.mjs --devices simsOmronNx102Modbus --render --seed`): render flow 1.56.0, seed 1.10.0, live flow 1.1.0,
screen 1.1.0. Then it was exported and installed over 1.0.0 on build.mfgx, with no gateway restart. Both tenants show
37 of 37 and every lamp lit.

## Releases 2026-12-02 (exported from mesIsa95, each linter clean)

Food Plant, MES, Robot and MQTT 1.3.1; Aerospace, Cheese, Distillery, Auto Assembly, Energy and Siemens S7 1.1.1; AMR Fleet
1.2.1; AI Data Center and i3X Packaging Line 1.1.1 (`apps/<app>/fuuz`); MTConnect 1.2.1 (`apps/mtconnect-cnc/fuuz`). They
ship the three-tab dashboards, the Native flows and the scrolling Event Console. The AI data center, i3X and MTConnect
packages now include the Native flows too (before, their Native tab had no live flow after a fresh install).

ControlLogix 1.3.0 is built and exported from mesIsa88Development (2026-12-02, linter clean): it describes that
tenant's setup (its own `sims-logix-gateway` and the 10 s `simsLogixL83eSlow` scan group); in mesIsa95 the ControlLogix
sits on `sims-gateway`, so the same selections don't exist there. In mesIsa88Development the definition is
`plantSimControlLogixEtherNetIp` (it came from an install), so build with
`node package.mjs --only simsLogix --definition simsLogix=plantSimControlLogixEtherNetIp --emit <dir> --versions-only`.
Its screens pass the newer (2026.12) screen validator there.

## Installed in mesIsa88Development (2026-12-02)

All 14 releases above installed as upgrades and completed: Food Plant, MES, Robot, MQTT 1.3.1; Aerospace, Cheese,
Distillery, Auto Assembly, Energy, S7, AI Data Center, i3X 1.1.1; MTConnect 1.2.1; AMR Fleet 1.2.2. ControlLogix 1.3.0 was
built there. Two first attempts errored, and both are fixed:
- Food Plant: "already has a draft version saved (1.9.0)". The installer refuses to create a screen version over an
  undeployed draft, so deploy or delete drafts before installing.
- AMR 1.2.1: "A record already exists in the DataFlowVersion model … simsAmrMissionRequest, number 1.1.0". The tenant
  had its own 1.1.0 of that flow, pushed directly, with a different id. AMR 1.2.2 ships the flow's 1.2.0.

Every dashboard (19 with packages, plus ControlLogix) renders all three tabs from the installed records. The HTML and
Native health cards report the tenant's real state (device Fault, gateway Offline). Live values weren't testable: both
gateways there have been offline since 2026-12-01, and the environment's message bus rejected every subscription
(RabbitMQ "PRECONDITION_FAILED – inequivalent arg 'x-expires'", including the platform's own data-change keys;
correlation ids cmx6acan200hy01a27ljv2pul, cmx6acan200i401a2erl8hu5y) after its 2026.12.0 upgrade. The Torque
station has no package or route there.

## Installed in mesIsa88Development (2026-11-29)

All 14 dashboards stream live there, and the Plant Simulators role's menu links all of them:
Food Plant, MES, Logix, Robot and MQTT 1.2.0, MTConnect 1.1.0, AI Data Center 1.0.0, and the Aerospace, Cheese,
Distillery and Auto Assembly factories 1.0.0, and Energy, Siemens S7 (OPC UA) and i3X Packaging Line 1.0.0 (2026-11-30; 17 dashboards). The .fuuz files are exported from mesIsa95 and linter clean.

AMR Fleet 1.1.0 (2026-11-30, 18 dashboards) installed with the workaround above (it shares `mqttTopics`): all 5
subscriptions report, and a mission request from the isa88 dashboard (M-8051, RCV-1 → RK-03) was accepted in a 500 ms
round trip, assigned to CB-01 at once and done after 237 s, with every step shown in the tracker.
