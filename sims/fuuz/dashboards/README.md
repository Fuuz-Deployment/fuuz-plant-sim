# Live device dashboards

One native Fuuz screen per simulator device. Each shows the device's health, every subscription's value,
gauges, counters and trends that update in real time, a live **data tree** of every value, and the native
**Event Console** (on its own tab) bound to the same device. The page is built from HTML ports of the shared-ui
kit (`kit.js`, `kit.css`: Pill, KpiTile, SurfaceCard, AngularGauge, TreeViewPro) and runs edge to edge, with no outer margin.

The native Data Tree element can't be used for the tree: it browses records of one data model over GraphQL and
has no subscription, so it can't show streaming values. The tree is the kit's TreeViewPro, rebuilt in HTML and fed
from the same live stream as the rest of the page: OPC UA node paths, Logix tag paths, decoded robot registers
and UOP bits, the MQTT Unified Namespace, or the MTConnect device model.

| Screen | Route | Device |
|---|---|---|
| Plant Sim Food Plant Dashboard | `/simsFoodPlant/plantSimFoodPlantDashboard` | `simsFoodPlantOpcua` (OPC UA) |
| Plant Sim MES Dashboard | `/simsMes/plantSimMesDashboard` | `simsMesOpcua` (OPC UA) |
| Plant Sim ControlLogix Dashboard | `/simsLogix/plantSimControlLogixDashboard` | `simsLogixL83e` (EtherNet/IP) |
| Plant Sim FANUC Robot Dashboard | `/simsRobot/plantSimFanucRobotDashboard` | `simsRobotModbus` (Modbus TCP) |
| Plant Sim MQTT Factory Dashboard | `/simsMqtt/plantSimMqttFactoryDashboard` | `simsMqttFactory` (MQTT, UNS + Sparkplug B) |
| Plant Sim AI Data Center Dashboard | `/simsAidc/plantSimAiDataCenterDashboard` | `simsAidcModbus` (Modbus TCP) + the GPU snapshot on `simsAidcIngestServer` (two streams, GPU heat map) |
| Plant Sim Aerospace Plant Dashboard | `/simsAerospace/plantSimAerospacePlantDashboard` | `simsAerospaceOpcua` (OPC UA) |
| Plant Sim Cheese Plant Dashboard | `/simsCheese/plantSimCheesePlantDashboard` | `simsCheeseLogix` (EtherNet/IP) |
| Plant Sim Distillery Dashboard | `/simsDistillery/plantSimDistilleryDashboard` | `simsDistilleryModbus` (Modbus TCP, 8 decoded register blocks) |
| Plant Sim Auto Assembly Plant Dashboard | `/simsAutoPlant/plantSimAutoAssemblyPlantDashboard` | `simsAutoPlantMqtt` (MQTT, gauges bound to UNS topics) |
| Plant Sim AMR Fleet Dashboard | `/simsAmr/plantSimAmrFleetDashboard` | `simsAmrFleetMqtt` (MQTT, VDA 5050 + fleet manager: live fleet map, robots, missions, alerts) |
| Plant Sim Building Management Dashboard | `/simsBms/plantSimBuildingManagementDashboard` | `simsBmsModbus` (Modbus TCP, 11 register blocks, floats high word first) |

The four factory layouts live in `factories.mjs` (appended to `DEVICES`). Extra widget and data options they use:
`progress` {key,min,max,unit,caption}; MQTT pages put every UNS topic under the key `uns:<area>/<device>/<metric>`;
`derive` takes `order: 'abcd'|'cdab'` and `i32` for 32-bit pairs. Role menu icons come from `menuIcon`.

The AMR fleet layout lives in `amr.mjs` (`kind: 'amr'`): page.js parses the VDA 5050 and fleet-manager topics itself
(`ingestAmr`), fleet KPIs become keys `k:<field>`, and the widgets `amrmap` (the site map from `amr.site`, robots moved
by CSS transitions, planned paths, chargers, closed aisles, a details panel), `amrrobots`, `amrmissions`, `amralerts`,
`amrevents` and the tree source `amr` render it (each list scrolls inside a fixed height). Missions are sent with a
**native** form at the top of the screen (Options inputs with the site's lists and a Flow Button); its inline
web flow runs the System flow `simsAmrMissionRequest` (`amr-flow.mjs`, pushed with `node push.mjs --only flows`; layouts
list such flows in `flows`, which `access.mjs` allows and `package.mjs` ships). `amrrequest` is the "your missions"
tracker: it follows the missions you sent, from the form's answer to done.

The AMR screen has a fourth tab, **Missions** (`missionsTab()` in `build.mjs`): the timeline page `amr-history.js`, rendered and fed by
the System flow `simsAmrMissionHistory`. An inline web flow hands it each `SimsAmrMission` that changes (Data Changes node). The
data models, their number sequence and the policies for them are in `amr-missions.mjs`; `amr-package.mjs` puts all of this into the
package when you run `node fuuz/refresh-packages.mjs mqtt-amr-fleet`.

## How it works

The screens are canvas (native) screens using the flow-generated HTML pattern:

```
Screen ─ (AMR) Form: native mission request (Options inputs, Flow Button)
       ─ Form ── $executeFlow("simsDeviceDashboard", { device, theme }) ── DisplayText (markdown: <iframe srcdoc>)
       ─ hidden bridge: Form simsFeed · Form simsHealth ($executeFlow … {health}) · Form simsSeed ($executeFlow … {seedOnly})
  inline web flows: one per stream  Device Subscription ── Set Field Value (simsFeed)
                    page load       Request ── Delay 15 s ── Load Form Data (health form) ── (loop)
                    AMR             Request (Flow Button) ── Execute Flow simsAmrMissionRequest ── Set Field Value (reply)
  tab 2: Native ── canvas tiles, gauges, trends and a value table, fed by the <device>Live Screen flow
  tab 3: Container ── Event Console (bindingKey = the device's subscriptions)
```

- **`simsDeviceDashboard`** (System flow, module `simsShared`) renders the page for any device (*Render* returns it as
  the `srcdoc` of an iframe); with `seedOnly` it reads the current values through the gateway (`$executeDeviceFunction`,
  inside a try/catch), with `health` it returns the device's health (Device, DeviceGatewayDevice, DeviceGateway,
  subscriptions).
- **All data access is native**: the screen's inline web flows and forms (`build.mjs`, `screen()`). One inline flow per
  stream subscribes to the device's subscriptions (Device Subscription node: one subscription, or `#` for all of the
  device) and writes each message into the hidden field `simsFeed`; a page-load inline flow reloads the health form every
  15 s; the seed form loads the starting values once.
- **The page** (`kit.js`, `kit.css`, `page.js`; plain DOM + SVG, no libraries) makes **no API calls** (no fetch, no
  socket, no token). It watches the hidden bridge fields in the screen's DOM (the iframe is same-origin) by their
  `data-data-path` and renders from them.
- **Layouts** are data, in `devices.mjs`: labels, units, gauges, state colors, trends, Modbus register decoding.

## The Native tab

Every dashboard screen has three tabs: **Dashboard** (the HTML page above), **Native** and **Event Console**. The Native tab is
built only from platform elements (no iframe, no page-side API calls), from the same layout data (`../native/generic.mjs`):

- one row per layout section: KPI / counter / state / lamp tiles, gauges (SVG transforms) and 2-minute trends; widgets with
  no native equivalent (data tree, UNS and Sparkplug browsers, bit grids, the GPU heat map) are covered by the **All values** table;
- **`<device>Live`** (Screen flow, the device's module): its device subscriptions -> *Message into context* -> *Decode*
  (`../native/decode.js`, the HTML page's decoding in ES5: register blocks, 32-bit floats, bits, UNS topics, MTConnect,
  AI data center and i3X snapshots) -> *Stamp time* -> upsert the value and history tables, set *last update*;
- **`simsNativeSeed`** (System flow, `simsShared`): the starting values, from `simsDeviceDashboard` in seedOnly mode, decoded the
  same way, so a value that never changes is not blank on a driver that publishes on change.

Platform conventions this relies on: a JavaScript node sees `$state.context` (not the payload) and returns the next payload;
a flow's id is its name with a letter after a digit capitalised (`simsI3xLine3Live` -> `simsI3XLine3Live`).
The ControlLogix Native tab is its own design (`../native/logix.mjs`, flows `simsLogixLive` / `simsLogixRead`).

`node --test ../native/test/decode.test.mjs` runs the decoder against message shapes captured from the platform.

## Alarm notifications

Five simulators report their active alarm in data Fuuz already reads, and each has a notification channel
(`../native/alarms.mjs`, pushed with `node ../native/push-alarms.mjs <mcpServer> [--records]`):

| Channel | Simulator | Alarm source |
|---|---|---|
| `simsLogixAlarms` | ControlLogix packaging line | `AlarmCode` tag |
| `simsCheeseAlarms` | Cheese plant (Logix) | `alarm_text` tag |
| `simsAerospaceAlarms` | Composite aerostructures (OPC UA) | `alarm_text` node |
| `simsDistilleryAlarms` | Bourbon distillery (Modbus) | `alarmCode`, word 0 of the PLANT block |
| `simsBmsAlarms` | Building management system (Modbus) | `alarmCode`, word 2 of the BLD block |
| `simsS7Alarms` | Siemens S7 packaging line (OPC UA) | `alarmWord0` bits (DB40) |

Raise an alarm in the simulator (Alarms page, a scenario, a fault): `<device>AlarmNotify` (Integration flow) decodes the
subscription, and when the active alarm is raised, changes or clears it sends a notification to the channel and emails the
channel's recipients (system email). OPC UA repeats unchanged values every scan, so the flow compares with the channel's last
notification and stays quiet on repeats. Every channel's recipient is the **Plant Simulators** role (`plantSimulatorsRecipient`):
users with that role get the emails; add users, other roles or plain addresses on the channel in Fuuz.

## Access

`access.mjs` defines the shared records every package ships with the same ids:

- Roles `plantSimulators` ("Plant Simulators": looks) and `plantSimulatorsOperator` ("Plant Simulators Operator": looks and
  operates), whose menu is one group linking every dashboard;
- AccessControlPolicy `plantSimulatorsView`: the dashboard screens, executing the flows that only read, querying
  `internetOfThings` models, and `websocket:deviceSubscription:*`;
- AccessControlPolicy `plantSimulatorsOperate`: executing the flows that change a simulator (`WRITES`);
- AccessControlPolicyGroups `plantSimulatorsViewers` (both roles) and `plantSimulatorsOperators` (the operator), each joined to its policy;
- a Route per dashboard.

After installing, assign yourself one of the roles (Access Control → Users), then switch to it.

## Build and push (in the tenant the records are built in)

```powershell
node build.mjs          # dist/: the flow and each screen design, with a sandbox lint and a parse check
node preview.mjs        # dist/preview/<device>.html: each page fed with fake data, to check layout offline
node push.mjs           # create or update the native flows and the screens through the tenant's MCP server, then deploy
                        # (--only flow pushes simsDeviceDashboard: it is shared with devices on other branches)
node access.mjs         # prints the GraphQL that creates routes, roles, policies and policy groups
```

`push.mjs` sends its arguments through `../tools/mcp-call.mjs`, which reads the MCP server's URL and token from
`~/.claude.json`; the flow is too large to send through a chat turn.

## Subscriptions publish every scan

The dashboards need every value, not just changes, so `tools/fuuz-wire.mjs` creates the OPC UA, Logix and
Modbus subscriptions with `continuousValues: true`. (The EtherNet/IP driver still publishes on change only; the
flow's starting read covers values that rarely change; it passes a program-scoped tag's `scope`, or the whole read fails. The
Modbus driver publishes a register block only when its words change, whatever `continuousValues` says.)
