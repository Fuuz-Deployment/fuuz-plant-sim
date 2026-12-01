# Live device dashboards

One native Fuuz screen per simulator device. Each shows the device's health, every subscription's value,
gauges, counters and trends that update in real time, a live **data tree** of every value, and the native
**Event Console** (on its own tab) bound to the same device. The page is built from HTML ports of the shared-ui
kit (`kit.js`, `kit.css`: Pill, KpiTile, SurfaceCard, AngularGauge, TreeViewPro) and runs edge to edge, with no outer margin.

The native Data Tree element can't be used for the tree: it browses records of one data model over GraphQL and
has no subscription, so it can't show streaming values. The tree is the kit's TreeViewPro, rebuilt in HTML and fed
from the same Socket.IO stream as the rest of the page: OPC UA node paths, Logix tag paths, decoded robot registers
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

The four factory layouts live in `factories.mjs` (appended to `DEVICES`). Extra widget and data options they use:
`progress` {key,min,max,unit,caption}; MQTT pages put every UNS topic under the key `uns:<area>/<device>/<metric>`;
`derive` takes `order: 'abcd'|'cdab'` and `i32` for 32-bit pairs. Role menu icons come from `menuIcon`.

## How it works

The screens are canvas (native) screens using the flow-generated HTML pattern:

```
Screen ─ Form ── $executeFlow("simsDeviceDashboard", { device, theme }) ── DisplayText (markdown: <iframe srcdoc>)
  tab 2: Native ── canvas tiles, gauges, trends and a value table, fed by the <device>Live Screen flow
  tab 3: Container ── Event Console (bindingKey = the device's subscriptions)
```

- **`simsDeviceDashboard`** (System flow, module `simsShared`) renders the page for any device:
  request, then *Read Current Values* (one `$executeDeviceFunction` read through the gateway, inside a try/catch),
  then *Render*, which returns the page as the `srcdoc` of an iframe.
- **The page** (`kit.js`, `kit.css`, `page.js`; plain DOM + SVG, no libraries) runs same-origin with Fuuz, as the signed-in
  user. It starts from the values the flow read, then:
  - streams live values from the platform's Socket.IO subscription bus, bound to
    `mfgx.tenant.<tenant>.deviceSubscription.<type>.<driver>.<device>.<gateway>.<subType>.#`;
  - polls device health (Device, DeviceGatewayDevice, DeviceGateway) over GraphQL every 15 s.
- **Layouts** are data, in `devices.mjs`: labels, units, gauges, state colours, trends, Modbus register decoding.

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
| `simsS7Alarms` | Siemens S7 packaging line (OPC UA) | `alarmWord0` bits (DB40) |

Raise an alarm in the simulator (Alarms page, a scenario, a fault): `<device>AlarmNotify` (Integration flow) decodes the
subscription, and when the active alarm is raised, changes or clears it sends a notification to the channel and emails the
channel's recipients (system email). OPC UA repeats unchanged values every scan, so the flow compares with the channel's last
notification and stays quiet on repeats. Every channel's recipient is the **Plant Simulators** role (`plantSimulatorsRecipient`):
users with that role get the emails; add users, other roles or plain addresses on the channel in Fuuz.

## Access

`access.mjs` defines the shared records every package ships with the same ids:

- Role `plantSimulators` ("Plant Simulators"), whose menu is one group linking every dashboard;
- AccessControlPolicy `plantSimulatorsView`: the dashboard screens, executing the render flow, querying
  `internetOfThings` models, and `websocket:deviceSubscription:*`;
- AccessControlPolicyGroup `plantSimulatorsViewers`, joined to the policy and the role;
- a Route per dashboard.

After installing, assign yourself the **Plant Simulators** role (Access Control → Users), then switch to it.

## Build and push (in the tenant the records are built in)

```powershell
node build.mjs          # dist/: the flow and each screen design, with a sandbox lint and a parse check
node preview.mjs        # dist/preview/<device>.html: each page fed with fake data, to check layout offline
node push.mjs           # create or update the native flows and the screens through the tenant's MCP server, then deploy
                        # (--only flow pushes simsDeviceDashboard: it is shared with devices on other branches)
node access.mjs         # prints the GraphQL that creates routes, role, policy and policy group
```

`push.mjs` sends its arguments through `../tools/mcp-call.mjs`, which reads the MCP server's URL and token from
`~/.claude.json`; the flow is too large to send through a chat turn.

## Subscriptions publish every scan

The dashboards need every value, not just changes, so `tools/fuuz-wire.mjs` creates the OPC UA, Logix and
Modbus subscriptions with `continuousValues: true`. (The EtherNet/IP driver still publishes on change only; the
flow's starting read covers values that rarely change; it passes a program-scoped tag's `scope`, or the whole read fails. The
Modbus driver publishes a register block only when its words change, whatever `continuousValues` says.)
