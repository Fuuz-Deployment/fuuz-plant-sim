# Fuuz Factory Simulation Suite

Realistic plant-floor equipment and business systems that run on your own computer, so you can build, test, demo and
teach Fuuz integrations without access to a real plant. Each simulator acts like one kind of real equipment, on its
native protocol and port (OPC UA, EtherNet/IP, Modbus TCP, S7comm, MQTT and Sparkplug B, MTConnect, Open Protocol,
CESMII i3X, SAP BAPI and OData, ZPL), with a web page to watch it run and to inject faults. The app is all you need to run
them. To send their data to Fuuz, add a Fuuz device gateway, which you pair once for all of them.

## How it works

This is the suite's one Fuuz Marketplace listing. Everything comes with it:

| Part | What it is | Where it runs |
|---|---|---|
| **Fuuz Kōjō**, the app | A dashboard to install simulators and turn each one on and off, a setup wizard, and an MCP server | your computer (Windows, macOS, Linux) |
| **The simulators** | One machine or business system each. The app installs them from this release (one archive each, listed in `sims.json`) | your computer, in the app |
| **The Fuuz packages** | The devices, subscriptions, flows and live dashboard for a simulator, bound to `sims-gateway`. The app gives each package's install URL | your Fuuz tenant |
| **The gateway and the broker**, optional | The Fuuz device gateway (`sims-gateway`), which sends the data to Fuuz, and an MQTT broker for the three MQTT simulators | your computer, in Docker |

1. The simulators run in the app and listen on your computer's own ports. Any client for their protocol can read them there.
2. To see the data in Fuuz, start the gateway and pair it with your tenant once, then install each simulator's Fuuz package
   into that tenant from the install URL the app shows. The gateway, in Docker, reaches the simulators at
   `host.docker.internal:<port>`, the address the packages' devices use.
3. Simulators that publish MQTT (the MQTT factory, the AMR fleet, the auto assembly plant) connect to a broker at
   `mqtt://localhost:1883`; the packages' MQTT devices reach the suite's broker from the gateway as `mqtt-broker:1883`.
4. Every simulator and every package has its own version. A suite release ships the current version of every
   simulator. The app shows which of the ones you installed have an update; **Update all** installs them.

## Why use them

- **Build before the plant is ready.** Write and test flows, device subscriptions and screens against equipment
  that answers like the real thing, with the vendor's own tag names, data types and error codes.
- **Demo with no hardware.** Every simulator runs a believable process (a dairy, a bourbon distillery, a steel
  coil line, an auto assembly plant, an AI data center...) with shifts, states, alarms and scenarios, and a Fuuz
  package with a live dashboard for most of them.
- **Teach and train.** Fuuz Bootcamp 301 runs on these simulators: learners connect, map, cut the network and
  check their own work.
- **Test the hard cases.** Drop the link, add latency, inject protocol errors and alarms, then show store and
  forward and how Fuuz recovers.

## Install

Download the app and turn on the simulators you want. That is the whole install: no Docker, no gateway and no Fuuz account.

The rest is optional:

| You want to | Add | Docker |
|---|---|---|
| run the simulators, watch them, inject faults, read them with your own clients | nothing | no |
| run the MQTT factory, the AMR fleet or the auto assembly plant | [an MQTT broker](#optional-the-mqtt-broker): ours, or one you have | only for ours |
| send the data to Fuuz, with the Fuuz packages and dashboards | [the Fuuz device gateway](#optional-the-fuuz-gateway) | yes |
| run the app itself in Docker, for example on a server | [`kojo.compose.yml`](#optional-everything-in-docker), instead of the app | yes |

### The app

Download Fuuz Kōjō for your computer and open it. Its dashboard is http://localhost:4880.

| Computer | Download |
|---|---|
| Windows 10 / 11 | [fuuz-sim-win-x64.exe](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/fuuz-sim-win-x64.exe) |
| Mac, Apple silicon | [fuuz-sim-darwin-arm64](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/fuuz-sim-darwin-arm64) |
| Mac, Intel | [fuuz-sim-darwin-x64](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/fuuz-sim-darwin-x64) |
| Linux, Intel / AMD | [fuuz-sim-linux-x64](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/fuuz-sim-linux-x64) |
| Linux, ARM | [fuuz-sim-linux-arm64](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/fuuz-sim-linux-arm64) |

The app is not signed with a Microsoft or Apple certificate, so the first start asks you to confirm:

- **Windows**: if SmartScreen shows "Windows protected your PC", click **More info**, then **Run anyway**.
- **macOS**: in Terminal, in the download folder, for example `chmod +x fuuz-sim-darwin-arm64 && xattr -c fuuz-sim-darwin-arm64 && ./fuuz-sim-darwin-arm64`.
- **Linux**: `chmod +x fuuz-sim-linux-x64 && ./fuuz-sim-linux-x64`.

In the dashboard, open All simulators › **Install and update**, install the simulators you want and turn them on. Each one's
page says if it needs something more on your computer: the two EtherNet/IP simulators need extra local addresses, and on Linux
the Siemens one needs the right to use port 102. The page has the command. The historian downloads InfluxDB (from
`dl.influxdata.com`) the first time it starts.

### Optional: the Fuuz gateway

The Fuuz device gateway reads the simulators and sends their data to your Fuuz tenant. The Fuuz packages are set up for this
one, by its name (`sims-gateway`) and the addresses it reaches the simulators at. It runs in Docker (Docker Desktop on Windows
and macOS, Docker Engine or Docker Desktop on Linux; OrbStack, Colima and Rancher Desktop work too). Download
[gateway.compose.yml](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/gateway.compose.yml)
and, in its folder:

```
docker network create --subnet 172.30.0.0/24 plant-floor
docker compose -p fuuz-sims-gateway -f gateway.compose.yml up -d
```

Then [connect it to Fuuz](#connect-to-fuuz).

Without a gateway, a Fuuz HTTP connection can read a simulator through Kōjō's cloud connector (**Cloud** in the menu). It needs
a Cloudflare tunnel of your own and flows of your own: the Fuuz packages use the gateway.

### Optional: the MQTT broker

The MQTT factory, the AMR fleet and the auto assembly plant publish to a broker at `mqtt://localhost:1883`. Without one they
run but have nowhere to publish. Use a broker you have (its address goes in the simulator's settings, **Broker URL**), or
ours, in Docker: download
[broker.compose.yml](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/broker.compose.yml)
and, in its folder:

```
docker network create --subnet 172.30.0.0/24 plant-floor
docker compose -p fuuz-sims-broker -f broker.compose.yml up -d
```

The network is the gateway's too: if you made it already, skip that line. The Fuuz packages for these three read our broker; with
your own, change the address of their MQTT device in Fuuz.

The gateway and the broker listen only on this computer (127.0.0.1):

| Service | Address |
|---|---|
| Fuuz device gateway (`sims-gateway`) | http://localhost:5990 |
| Gateway console (WAN cut and restore, store and forward, proxy settings) | http://localhost:4860/ui |
| MQTT broker | mqtt://localhost:1883, websockets on 9001 |

### Optional: everything in Docker

For servers, and teams that already use Docker: one file runs the app, the gateway and the broker, instead of all the above.
Give Docker about 1.5 GB of memory plus 130 MB for each simulator you turn on (the historian needs 750 MB), or 8 GB for all
of them. In Docker Desktop: Settings › Resources.

Download [kojo.compose.yml](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/kojo.compose.yml) and, in its folder:

```
docker compose -f kojo.compose.yml up -d
```

It starts Fuuz Kōjō (http://localhost:4880), the gateway (http://localhost:5990) and the broker, and creates its own
networks. Do not run it next to the app or the two files above: they use the same ports. `down` keeps the simulators and the
pairing, `down -v` deletes them. After a restart or an update, the simulators
that were on start again by themselves. If the gateway ever reaches 2 GB of memory, Docker starts it again with its pairing
kept; `GATEWAY_MEM_LIMIT=4g` allows more.

To update: `docker compose -f kojo.compose.yml down`, download the new file over the old one, then
`docker compose -f kojo.compose.yml pull` and `docker compose -f kojo.compose.yml up -d`. Then update the simulators: in
Kōjō, All simulators › Install and update › **Update all**. Any change you made in the old file (a port line you deleted)
has to be made in the new one; settings in a `.env` file stay.

If Docker says a port is already in use, delete that port's line under `kojo:` in the file: the gateway still reaches the
simulator. For the gateway, its console and the broker, choose other ports instead: set `GATEWAY_PORT`, `CONSOLE_PORT`,
`MQTT_BROKER_PORT` or `MQTT_BROKER_WS_PORT` before `up -d`, or put them in a `.env` file next to the compose file.

### Open it to other computers

This is about the parts that run in Docker: there, everything answers this computer only. Set these before `up -d`, or in a
`.env` file next to the compose file:

| Setting | Opens |
|---|---|
| `SIMS_BIND=0.0.0.0` | the MQTT broker, and with `kojo.compose.yml` the simulators and their pages. The broker and most simulators ask for no password |
| `GATEWAY_BIND=0.0.0.0` | the gateway and its console. Set `CONSOLE_TOKEN` to a password of your own as well: without it, the console shows its pages but changes nothing |

Up to 1.0.5, `SIMS_BIND` opened the gateway and its console too. Kōjō's own dashboard is never opened by these. It also
refuses the other containers on Kōjō's networks, but with Docker Desktop a container may still reach this computer's own
ports through Docker's address for it, so run only containers you trust.

### Check a download

`SHA256SUMS` in the release lists every file's checksum and `SHA256SUMS.sig` is Fuuz's signature over that list. To check
the files you downloaded, put both next to them and run this in a terminal with OpenSSL 3 (on a Mac `brew install openssl`,
on Windows Git Bash). It should say `Signature Verified Successfully`, then `OK` for each file:

```bash
# is the list from Fuuz? then, are the files the ones in it?
echo 'MCowBQYDK2VwAyEAgJVlqwSWNBfEGKn3vnH/+2lWOb1rTq7uv5WMikT5YZI=' | openssl base64 -d -A -out fuuz.key
head -n 1 SHA256SUMS.sig | openssl base64 -d -A -out fuuz.sig
openssl pkeyutl -verify -pubin -keyform DER -inkey fuuz.key -rawin -in SHA256SUMS -sigfile fuuz.sig
shasum -a 256 --ignore-missing -c SHA256SUMS
```

The app checks the simulators it installs by itself.

### Connect to Fuuz

With the [Fuuz gateway](#optional-the-fuuz-gateway) running:

1. Open the gateway at http://localhost:5990 and sign in with your Fuuz email, password and domain. On the next screen
   pick your tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as **`sims-gateway`**
   (only once, one tenant per gateway).
2. Open a simulator's page from the Kōjō dashboard. Its **Connect to Fuuz** steps link to its Fuuz package, the
   role to give yourself and its dashboard.

To update the gateway next to the app: `docker compose -p fuuz-sims-gateway -f gateway.compose.yml pull gateway && docker compose -p fuuz-sims-gateway -f gateway.compose.yml up -d`.
The pairing lives in the gateway's data volume: `down` keeps it. Kōjō's Help › Connecting a gateway has the command that forgets it.

### The gateway on each computer

If you use it, what to know about Docker:

| | Windows 10 / 11 | macOS | Linux |
|---|---|---|---|
| Docker's license | Docker Desktop: free under 250 employees and USD 10 million revenue, a paid subscription above that | same as Windows | Docker Engine is free and open source |
| After the computer restarts | start Docker Desktop, or turn on its *Start Docker Desktop when you sign in* | same as Windows | Docker Engine starts by itself (`sudo systemctl enable --now docker` if it does not) |
| The Fuuz gateway image | runs natively on Intel/AMD | runs emulated on Apple silicon (keep Docker Desktop's *Use Rosetta for x86_64/amd64 emulation* on) | on ARM (a Raspberry Pi, an ARM server) install the emulator once first: `docker run --privileged --rm tonistiigi/binfmt --install amd64` |
| Reaching the simulators on the host | the compose file maps `host.docker.internal` to this computer. With a Docker Engine inside WSL instead of Docker Desktop, see [below](#the-gateway-on-another-computer-or-in-wsl) | the compose file maps `host.docker.internal` to this computer | the compose file maps `host.docker.internal` to this computer (`host-gateway`) |

On a Linux machine without a desktop (a server you reach over SSH) no browser opens: forward the ports and open them
on your own computer, e.g. `ssh -L 4880:localhost:4880 -L 5990:localhost:5990 -L 4860:localhost:4860 <server>`. Add one `-L` for each simulator
page you want to open; its port is on the simulator's page in Kōjō.

### The gateway on another computer, or in WSL

The gateway can run on another computer than the simulators. A Docker Engine inside WSL counts as one: it is not on Windows
itself.

1. Before `up -d`, set `SIMS_HOST` to the IP address of the computer with the simulators, or put it in a `.env` file next to
   the gateway's compose file. In WSL it is the address `ip route show default` prints; it can change when Windows restarts.
2. On the computer with the simulators, let the firewall accept connections to Fuuz Kōjō. On Windows that is the question the
   first start asks; for WSL and networks Windows calls public, allow public networks too.
3. The MQTT simulators need the broker next to the gateway. On another computer, start it there with `SIMS_BIND=0.0.0.0` and
   put `mqtt://<that computer>:1883` in the simulators' settings (**Broker URL**).
4. The ControlLogix and cheese plant simulators need nothing more, and their devices in Fuuz stay as they are. Their addresses,
   198.18.0.x, exist only on the computer they run on, so the gateway's console sends what goes there to `SIMS_HOST`, on TCP
   ports 44831, 44832 and 44892. Both the gateway's files and these two simulators must be of a version that has those ports
   (a simulator lists its ports on its page in Kōjō). A Fuuz gateway installed without Docker, on another computer, cannot read these two.

A simulator's **Clients** page shows the gateway's heartbeat. From another computer it is listed by that computer's address.

## Bundles

A bundle is a set of simulators that go together. Install and turn on the ones it lists:

| Bundle | For | Simulators |
|---|---|---|
| `bootcamp-301` | Everything the Fuuz Bootcamp 301 integration courses use | zpl-printer, opcua-food-plant, opcua-mes, sap-s4hana, historian, enip-logix, mqtt-factory, enip-cheese |
| `mes-developer` | Everything the Fuuz MES developer course uses | opcua-food-plant, enip-logix, s7-siemens, sap-s4hana |
| `discrete` | Discrete manufacturing and MES: machining, robots, fastening, assembly, an MES | opcua-mes, mtconnect-cnc, modbus-fanuc-robot, openprotocol-torque, mqtt-auto-plant, opcua-aerospace, coil-line, zpl-printer, weigh-scale |
| `process` | Process and batch: food, dairy, cheese, distilling, painting, packaging, a historian | opcua-food-plant, enip-cheese, modbus-distillery, ecoat-line, omron-nx, historian |
| `protocols` | Protocols starter: one simulator per common plant protocol | opcua-food-plant, enip-logix, modbus-energy, s7-siemens, mqtt-factory, mtconnect-cnc, openprotocol-torque, i3x-packaging |
| `business` | Business systems: SAP ECC, S/4HANA and Gateway OData, with an MES | sap-ecc, sap-s4hana, sap-odata-mock, opcua-mes |
| `facilities` | Facilities and energy: building management, an AI data center, energy meters | bms-building, ai-datacenter, modbus-energy |

## The simulators

| Simulator | What it is | Why use it | Fuuz package |
|---|---|---|---|
| `opcua-food-plant` | A fluid-milk dairy on OPC UA: silos, an HTST pasteurizer (a food-safety CCP), a PackML filling line with an MES interface (order download handshake, andon light, good count, heartbeat), CIP, refrigeration, utilities. 189 tags | The everyday OPC UA plant: subscriptions, OEE, label printing off the filler, MES order download. Bootcamp courses 1, 4 and 11, and the MES developer course | [Plant Sim OPC UA Food Plant](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/opcua-food-plant) |
| `opcua-mes` | An on-premise MES over OPC UA: jobs on four work centers | Pull jobs and counts from an MES, calculate OEE, buffer through a network cut. Bootcamp courses 2, 7 and 9 | [Plant Sim OPC UA MES](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/opcua-mes) |
| `opcua-aerospace` | An AS9100 aerostructures plant: composite cleanroom, autoclaves, 5-axis machining, C-scan, CMM, serialized traceability | Regulated, serialized manufacturing with first-article inspection and NCRs | [Plant Sim Aerospace Plant](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/opcua-aerospace) |
| `coil-line` | A steel service center: roll-forming, cut-to-length and slitting lines with coils, jobs and shifts | Discrete metals processing with jobs, coils, cut lines and line coupling | [Plant Sim Coil Line](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/coil-line) |
| `ecoat-line` | A nine-tank pretreatment and e-coat dip line with hoists and a cure oven | Process and batch data from a paint shop | [Plant Sim E-coat Line](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/ecoat-line) |
| `enip-logix` | An Allen-Bradley ControlLogix 5580 on EtherNet/IP: tags, UDTs, program-scoped tags | Read and write a Rockwell PLC both ways. Bootcamp course 5 | [Plant Sim ControlLogix EtherNet-IP](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/enip-logix) |
| `enip-cheese` | A cheese make room run by one ControlLogix | A whole process behind one Rockwell controller, with alarms to notify on. Bootcamp course 8 | [Plant Sim Cheese Plant](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/enip-cheese) |
| `s7-siemens` | Siemens S7-1500, S7-1200 and S7-300 CPUs on S7comm, with the CPU's OPC UA server | Connect to Siemens PLCs with an S7 driver or over OPC UA | [Plant Sim Siemens S7 (OPC UA)](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/s7-siemens) |
| `omron-nx` | An Omron NX / NJ / CP2E flow wrapper cell with checkweigher and reject gate (OPC UA + Modbus TCP) | Packaging machine data from Omron controllers | [Plant Sim Omron Flow Wrapper](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/omron-nx) |
| `modbus-distillery` | A Kentucky bourbon distillery on one Modbus TCP PLC, grain mill to bottling | A full process plant on plain Modbus registers | [Plant Sim Distillery](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/modbus-distillery) |
| `modbus-energy` | Energy meters and a drive with the vendors' own register maps | Energy monitoring and drive data over Modbus | [Plant Sim Energy (Meters + Drive)](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/modbus-energy) |
| `modbus-fanuc-robot` | A FANUC R-30iB Plus robot controller (SNPX, Modbus TCP) running pick-and-place | Robot status, UOP signals and alarms | [Plant Sim FANUC Robot (Modbus TCP)](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/modbus-fanuc-robot) |
| `bms-building` | A two-floor office and light-assembly building: air handlers, zones, plant, lighting, meters (Modbus TCP + OPC UA) | Building and facilities data next to production | [Plant Sim Building Management](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/bms-building) |
| `ai-datacenter` | An AI pod: 4 liquid-cooled NVIDIA GB200 NVL72 racks, CDUs, CRAHs, UPS and PUE | Data center power and cooling, where one failure shows everywhere | [Plant Sim AI Data Center](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/ai-datacenter) |
| `mqtt-factory` | A factory of 10 devices publishing Sparkplug B, UNS JSON and VDA 5050 | MQTT, Sparkplug B and a Unified Namespace. Bootcamp course 6 | [Plant Sim MQTT Factory](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/mqtt-factory) |
| `mqtt-auto-plant` | A vehicle assembly plant publishing a UNS and Sparkplug B | An OEM-style Unified Namespace with andon, line states and VINs | [Plant Sim Auto Assembly Plant](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/mqtt-auto-plant) |
| `mqtt-amr-fleet` | Ten autonomous mobile robots (VDA 5050 over MQTT) and their fleet manager's REST API | Intralogistics: robot state, missions and fleet KPIs | [Plant Sim AMR Fleet](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/mqtt-amr-fleet) |
| `mtconnect-cnc` | CNC machines served as MTConnect agents | Machine monitoring on MTConnect, which Fuuz reads with flows | [Plant Sim MTConnect CNCs](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/mtconnect-cnc) |
| `openprotocol-torque` | A wheel-hub fastening station: a nutrunner on an Open Protocol torque controller | Bolt-by-bolt torque traceability tied to the VIN | [Plant Sim Torque Station (Open Protocol)](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/openprotocol-torque) |
| `i3x-packaging` | A CESMII i3X 1.0 server over a bottling and packaging line | Contextualized data from an i3X platform: types, hierarchy, relationships | [Plant Sim i3X Packaging Line](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/i3x-packaging) |
| `historian` | An InfluxDB 3 historian holding a day of history from three of the plants | Read history from and write values to an on-premise historian. Bootcamp course 4 | [Plant Sim Historian](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/historian) |
| `zpl-printer` | A 4-inch industrial thermal label printer on raw TCP 9100 that shows what it printed | Design and print labels from Fuuz. Bootcamp course 1 | [Plant Sim Labels](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/zpl-printer) |
| `weigh-scale` | An industrial weigh scale and filling terminal (MT-SICS compatible), with continuous output and shared data | Reading weights, tare and zero, fills to a target, and writing setpoints back from Fuuz | [Plant Sim Weigh Scale](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/weigh-scale) |
| `sap-ecc` | SAP ECC 6.0 with real BAPI and RFC interfaces and persistent data | ERP integration over BAPIs: orders, confirmations, goods movements | [Plant Sim SAP ECC](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/sap-ecc) |
| `sap-s4hana` | On-premise S/4HANA over SAP Gateway: the released `API_*` OData services, with embedded EWM | Push and pull orders and confirmations with S/4HANA. Bootcamp courses 3 and 11 | [Plant Sim SAP S-4HANA](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/sap-s4hana) |
| `sap-odata-mock` | An ECC with SAP Gateway serving production orders over OData V2 | The SAP OData path in Fuuz without an SAP system | none (use your own flows) |

Each simulator's page (its Connect to Fuuz steps, tags, alarms and scenarios) opens at `http://localhost:<port>`
while it runs; the Kōjō dashboard links each one.

## Support

Fuuz: https://www.fuuz.com. These simulators are for development, demos and training, not for production use.
