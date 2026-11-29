# Fuuz packages for the simulators

Each simulator that connects to Fuuz through a native gateway driver has its own Fuuz package. Install a package in
any tenant whose device gateway (id `plant-sim-gateway`) can reach that simulator on the `plant-floor` network, and the
gateway starts reading it, with no other setup.

| Package | Simulator | Device (driver) | Subscriptions |
|---|---|---|---|
| `simsFoodPlant`: Plant Sim OPC UA Food Plant | [opcua-food-plant](../apps/opcua-food-plant) | `simsFoodPlantOpcua` (opcuaClient) | 11 nodes |
| `simsMes`: Plant Sim OPC UA MES | [opcua-mes](../apps/opcua-mes) | `simsMesOpcua` (opcuaClient) | 12 nodes |
| `simsLogix`: Plant Sim ControlLogix EtherNet-IP | [enip-logix](../apps/enip-logix) | `simsLogixL83e` (ethernetIpPlc) | 8 tags |
| `simsRobot`: Plant Sim FANUC Robot (Modbus TCP) | [modbus-fanuc-robot](../apps/modbus-fanuc-robot) | `simsRobotModbus` (modbusTCP) | 6 register blocks |
| `simsMqtt`: Plant Sim MQTT Factory | [mqtt-factory](../apps/mqtt-factory) | `simsMqttFactory` (mqttClient) | 2 topics (UNS, Sparkplug B) |

The MTConnect CNCs have their own package with flows, because Fuuz has no MTConnect driver. See
[apps/mtconnect-cnc/fuuz](../apps/mtconnect-cnc/fuuz/README.md).

Each package holds the device, its link to `plant-sim-gateway` and its subscriptions. These packages have no flows, so
they need no module. The data appears on the subscriptions' topics; in Fuuz, watch it in **Event Explorer**, or
listen to it from any flow with a Device Subscription node.

## Prerequisites in the target tenant
- A device gateway with id **`plant-sim-gateway`** on the `plant-floor` network. A gateway registers itself when you
  pair it, so it can't ship in a package. The packages' linter options therefore ignore the gateway dependency checks
  (`MissingModelDependency` and `MissingDataDependency`), and every other check stays on. To test in a second tenant,
  pair [../apps/mtconnect-cnc/fuuz/test-gateway](../apps/mtconnect-cnc/fuuz/test-gateway/docker-compose.yml).
- The simulator running on `plant-floor`, from `sims/docker-compose.yml`. The Logix device addresses the PLC by its
  static plant-floor IP, `172.30.0.31`.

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

## Known issue: one OPC UA package per tenant
The installer rejects a package whose subscriptions share a subscription type (`deviceSubscriptionTypeId`, for OPC UA
`nodeValues`) with subscriptions already in the tenant: "Cannot create DeviceSubscription data: *n* documents have
conflicting unique fields", where *n* is the number already there. In mesIsa88Development, MES failed this way after
Food Plant had installed. The other drivers use different types, so they install side by side. The database allows
it (mesIsa95 holds both sets), so this looks like an installer check, not a real conflict.

Workaround: create the failed package's subscriptions with `createDeviceSubscription` in the API Explorer (same ids and
fields as the source tenant). The installer creates the Device and DeviceGatewayDevice before it fails, so only the
subscriptions are missing. This is how MES was completed in mesIsa88Development.
