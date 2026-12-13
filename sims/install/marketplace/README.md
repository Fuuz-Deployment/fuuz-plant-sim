# Fuuz Factory Simulation Suite

Realistic plant-floor equipment and business systems that run on your own computer, in Docker, so you can build,
test, demo and teach Fuuz integrations without access to a real plant. Each simulator acts like one kind of real
equipment, on its native protocol and port (OPC UA, EtherNet/IP, Modbus TCP, S7comm, MQTT and Sparkplug B,
MTConnect, Open Protocol, CESMII i3X, SAP BAPI and OData, ZPL), with a web page to watch it run and to inject faults.
All of them share one Fuuz device gateway, which you pair once.

**Two short explainers:** [How the suite works](docs/Factory-Simulation-Suite-How-It-Works.pdf) and
[Fuuz packages for each simulator](docs/Factory-Simulation-Suite-Fuuz-Packages.pdf) (PDF, 2 pages each).

## How it works

Three kinds of Fuuz Marketplace listing work together:

| Listing | What it is | Where it runs |
|---|---|---|
| **Factory Simulation Suite** (this one) | The installers for Windows, macOS and Linux, the launch panel, the shared Fuuz device gateway (`sims-gateway`) and the plant-floor MQTT broker. You install it once; it carries no simulators of its own | your computer |
| **Part 1: a simulator**, e.g. [Factory Sim OPC UA Food Plant](https://marketplace.fuuz.com/apps/factory-sim-opc-ua-food-plant) | One machine or business system, in Docker, from its own repo and release (`Fuuz-Deployment/factory-sim-<name>`) | your computer |
| **Part 2: its Fuuz package**, e.g. [Factory Sim OPC UA Food Plant Package](https://marketplace.fuuz.com/apps/factory-pkg-opc-ua-food-plant) | The devices, subscriptions, flows and live dashboard for that simulator, bound to `sims-gateway` (`Fuuz-Deployment/factory-pkg-<name>`) | your Fuuz tenant |

1. The installer and the launch panel list every simulator (Part 1) that Fuuz has **approved** on the marketplace, at
   the approved version.
2. Before installing one, they check its release against what Fuuz approved: the commit it was built from, the
   SHA-256 of its compose file, and its Docker image, pinned by digest. A release that changed after approval is
   skipped with a warning and never installs.
3. You pair the gateway with your tenant once, then install each simulator's Fuuz package (Part 2) into that tenant
   from the marketplace. Its dashboard goes live straight away.
4. Every simulator and every package has its own version. When Fuuz approves a new version, the launch panel shows
   **Update** for that simulator only, and a new simulator shows up as soon as its listing is approved, with no new
   suite release.

Historian, SAP ECC, SAP S/4HANA, the ZPL label printer and SAP Gateway OData have their own repos and releases but no
listings yet, because their Fuuz packages are still being built. Until they are listed, the suite installs them itself.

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

One installer for all of them: you pick what you want, and it downloads only that. You need a 64-bit Windows 10 or
11, macOS or Linux computer with 8 GB of memory (16 GB to run many at once) and 10 GB of free disk. The installer
installs Docker if you don't have it (it asks first).

| | Windows | macOS | Linux |
|---|---|---|---|
| Pick from a list | [Install-Simulators.cmd](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/Install-Simulators.cmd): double-click it | [Install-Simulators-macOS.zip](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/Install-Simulators-macOS.zip): double-click it, then the `.command` inside | [Install-Simulators-Linux.zip](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/Install-Simulators-Linux.zip): unzip, double-click the `.sh` inside |
| A bundle | `Install-<Bundle>Bundle.cmd` from the [latest release](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest), e.g. [Install-Bootcamp301Bundle.cmd](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/Install-Bootcamp301Bundle.cmd) | `Install-<Bundle>Bundle-macOS.zip`, e.g. [Install-Bootcamp301Bundle-macOS.zip](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/Install-Bootcamp301Bundle-macOS.zip) | `Install-<Bundle>Bundle-Linux.zip`, e.g. [Install-Bootcamp301Bundle-Linux.zip](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/Install-Bootcamp301Bundle-Linux.zip) |
| One simulator | `Install-<simulator>.cmd` from the latest release | the list above, or the one-liner below | the list above, or the one-liner below |
| All of them | [Install-AllSimulators.cmd](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/Install-AllSimulators.cmd) | [Install-AllSimulators-macOS.zip](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/Install-AllSimulators-macOS.zip) | [Install-AllSimulators-Linux.zip](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/Install-AllSimulators-Linux.zip) |

The macOS and Linux files aren't signed. The first time on a Mac, macOS says it can't verify the file: click **Done**,
open System Settings → **Privacy & Security**, click **Open Anyway** and confirm (on macOS 14 and earlier, right-click
the file → **Open**). On Linux, if the file manager opens the `.sh` as text, right-click it → **Run as a Program**.
Or use the one-liner in Terminal: `curl -fsSL https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/install.sh | bash -s -- --bundle bootcamp-301`
(a simulator id, `all`, or nothing to pick from a list, in place of `--bundle bootcamp-301`).

Or, in PowerShell: `& ([scriptblock]::Create((irm https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/install.ps1)))`, with `-Bundle <bundle>`,
`-Sim <simulator>[,<simulator>]` or `-Sim all`, or nothing to pick from the list.

Then:

1. Open the gateway at http://localhost:5990 and sign in with your Fuuz email, password and domain. On the next screen
   pick your tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as **`sims-gateway`**
   (only once, one tenant per gateway).
2. Open a simulator's page. Its **Connect to Fuuz** steps link to its Fuuz package, the role to give yourself and
   its dashboard.

### Windows, macOS and Linux

The simulators, the gateway and the steps in Fuuz are the same everywhere. What differs is how Docker gets onto
the computer and how you run the installer:

| | Windows 10 / 11 | macOS | Linux |
|---|---|---|---|
| Run the installer | double-click a `.cmd` (if Windows warns that it came from the internet: **More info** → **Run anyway**), or the PowerShell one-liner | double-click a `-macOS.zip`, then the `.command` inside (the first time, macOS can't verify it: **Done**, then System Settings → **Privacy & Security** → **Open Anyway**; on macOS 14 and earlier, right-click → **Open**), or the `curl` one-liner in Terminal | unzip a `-Linux.zip` and double-click the `.sh` inside, which opens a terminal (or right-click → **Run as a Program**), or the `curl` one-liner in a terminal |
| Docker it installs, if there is none (it asks first) | Docker Desktop, plus WSL 2 if missing. Windows asks for administrator permission and may need **one restart**; the installer carries on by itself after you sign in again | Docker Desktop (about 700 MB, the build for Apple silicon or Intel). Your Mac password is asked for | Docker Engine, with Docker's own script and `sudo`. You are added to the `docker` group: log out and back in to use `docker` without `sudo` |
| Docker's license | Docker Desktop: free under 250 employees and USD 10 million revenue, a paid subscription above that | same as Windows | Docker Engine is free and open source |
| Docker engines it also uses | any running one: Docker Desktop, Rancher Desktop, Docker Engine inside WSL | Docker Desktop, OrbStack, Colima, Rancher Desktop | Docker Engine, Docker Desktop for Linux |
| Where it keeps its files | `%LOCALAPPDATA%\FuuzSims` | `~/.fuuz-sims` | `~/.fuuz-sims` |
| Shortcuts | Start menu → **Factory Simulation Suite** (launch panel, gateway, each simulator); the first install asks whether to add desktop shortcuts to the launch panel, the gateway and its console | the first install asks whether to add desktop shortcuts to the launch panel, the gateway and its console (`.webloc` files) | the first install asks whether to add launchers for the launch panel, the gateway and its console, on the desktop and in the applications menu |
| After the computer restarts | start Docker Desktop, or turn on its *Start Docker Desktop when you sign in* | same as Windows | Docker Engine starts by itself (`sudo systemctl enable --now docker` if it does not) |
| Memory for many simulators | Docker gets half the computer's memory by default (WSL 2): raise `memory=` under `[wsl2]` in `%UserProfile%\.wslconfig` | Docker Desktop → Settings → Resources → Memory | no limit with Docker Engine |
| The Fuuz gateway | runs natively on Intel/AMD | runs emulated on Apple silicon (keep Docker Desktop's *Use Rosetta for x86_64/amd64 emulation* on): run at most 4 simulators at once | on ARM (a Raspberry Pi, an ARM server) install the emulator once first: `docker run --privileged --rm tonistiigi/binfmt --install amd64` |
| Other computers reaching the simulators (`-RemoteAccess` / `--remote-access`) | allow Docker in Windows Defender Firewall. With Docker Engine inside WSL instead of Docker Desktop, it takes WSL mirrored networking or a `netsh interface portproxy` rule | allow Docker in System Settings → Network → Firewall | Docker opens the ports itself, ahead of ufw or firewalld |

On a Linux machine without a desktop (a server you reach over SSH) no browser opens: forward the ports and open them
on your own computer, e.g. `ssh -L 7990:localhost:7990 -L 5990:localhost:5990 <server>`.

## The launch panel

The installer also starts the launch panel at **http://localhost:7990**. It lists every simulator Fuuz has approved
on the marketplace, shows the installed ones live (state, tags, alarms, clients), and has **Install**, **Remove**,
**Start**, **Stop** and **Update** buttons for each, plus **Install bundle**. When Fuuz approves a newer version of a
simulator, the panel shows **Update available** with the version, so after the first install you rarely need the
installer again. New simulators show up in the panel and the installer's list as soon as their listing is approved.
The panel keeps each simulator's descriptor once it has read it, so installed versions keep working offline.

The installer still does everything from the command line: `-Status` / `--status` shows what is running, `-Reset` /
`--reset` starts a simulator over, and `-Sim all -Uninstall -RemoveData -RemoveImages` / `all --uninstall
--remove-data --remove-images` removes everything. Running it again updates what you name. To run it with one of
these options (put any other option in place of `-Status` / `--status`):

- **Windows** (PowerShell): `& ([scriptblock]::Create((irm https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/install.ps1))) -Status`
- **macOS and Linux**: `curl -fsSL https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/install.sh | bash -s -- --status`

## Bundles

| Bundle | For | Simulators |
|---|---|---|
| `bootcamp-301` | Everything the Fuuz Bootcamp 301 integration courses use | zpl-printer, opcua-food-plant, opcua-mes, sap-s4hana, historian, enip-logix, mqtt-factory, enip-cheese |
| `mes-developer` | Everything the Fuuz MES developer course uses | opcua-food-plant, enip-logix, s7-siemens, sap-s4hana |
| `discrete` | Discrete manufacturing and MES: machining, robots, fastening, assembly, an MES | opcua-mes, mtconnect-cnc, modbus-fanuc-robot, openprotocol-torque, mqtt-auto-plant, opcua-aerospace, coil-line, zpl-printer |
| `process` | Process and batch: food, dairy, cheese, distilling, painting, packaging, a historian | opcua-food-plant, enip-cheese, modbus-distillery, ecoat-line, omron-nx, historian |
| `protocols` | Protocols starter: one simulator per common plant protocol | opcua-food-plant, enip-logix, modbus-energy, s7-siemens, mqtt-factory, mtconnect-cnc, openprotocol-torque, i3x-packaging |
| `business` | Business systems: SAP ECC, S/4HANA and Gateway OData, with an MES | sap-ecc, sap-s4hana, sap-odata-mock, opcua-mes |
| `facilities` | Facilities and energy: building management, an AI data center, energy meters | bms-building, ai-datacenter, modbus-energy |

## The simulators

| Simulator | What it is | Why use it | Part 1: simulator listing | Part 2: Fuuz package listing |
|---|---|---|---|---|
| `opcua-food-plant` | A fluid-milk dairy on OPC UA: silos, an HTST pasteurizer (a food-safety CCP), a PackML filling line with an MES interface (order download handshake, andon light, good count, heartbeat), CIP, refrigeration, utilities. 189 tags | The everyday OPC UA plant: subscriptions, OEE, label printing off the filler, MES order download. Bootcamp courses 1, 4 and 11, and the MES developer course | [Factory Sim OPC UA Food Plant](https://marketplace.fuuz.com/apps/factory-sim-opc-ua-food-plant) | [Factory Sim OPC UA Food Plant Package](https://marketplace.fuuz.com/apps/factory-pkg-opc-ua-food-plant) |
| `opcua-mes` | An on-premise MES over OPC UA: jobs on four work centers | Pull jobs and counts from an MES, calculate OEE, buffer through a network cut. Bootcamp courses 2, 7 and 9 | [Factory Sim OPC UA MES](https://marketplace.fuuz.com/apps/factory-sim-opc-ua-mes) | [Factory Sim OPC UA MES Package](https://marketplace.fuuz.com/apps/factory-pkg-opc-ua-mes) |
| `opcua-aerospace` | An AS9100 aerostructures plant: composite cleanroom, autoclaves, 5-axis machining, C-scan, CMM, serialized traceability | Regulated, serialized manufacturing with first-article inspection and NCRs | [Factory Sim Aerospace Plant](https://marketplace.fuuz.com/apps/factory-sim-aerospace-plant) | [Factory Sim Aerospace Plant Package](https://marketplace.fuuz.com/apps/factory-pkg-aerospace-plant) |
| `coil-line` | A steel service center: roll-forming, cut-to-length and slitting lines with coils, jobs and shifts | Discrete metals processing with jobs, coils, cut lines and line coupling | [Factory Sim Coil Line](https://marketplace.fuuz.com/apps/factory-sim-coil-line) | [Factory Sim Coil Line Package](https://marketplace.fuuz.com/apps/factory-pkg-coil-line) |
| `ecoat-line` | A nine-tank pretreatment and e-coat dip line with hoists and a cure oven | Process and batch data from a paint shop | [Factory Sim E-coat Line](https://marketplace.fuuz.com/apps/factory-sim-e-coat-line) | [Factory Sim E-coat Line Package](https://marketplace.fuuz.com/apps/factory-pkg-e-coat-line) |
| `enip-logix` | An Allen-Bradley ControlLogix 5580 on EtherNet/IP: tags, UDTs, program-scoped tags | Read and write a Rockwell PLC both ways. Bootcamp course 5 | [Factory Sim ControlLogix EtherNet-IP](https://marketplace.fuuz.com/apps/factory-sim-controllogix-ethernet-ip) | [Factory Sim ControlLogix EtherNet-IP Package](https://marketplace.fuuz.com/apps/factory-pkg-controllogix-ethernet-ip) |
| `enip-cheese` | A cheese make room run by one ControlLogix | A whole process behind one Rockwell controller, with alarms to notify on. Bootcamp course 8 | [Factory Sim Cheese Plant](https://marketplace.fuuz.com/apps/factory-sim-cheese-plant) | [Factory Sim Cheese Plant Package](https://marketplace.fuuz.com/apps/factory-pkg-cheese-plant) |
| `s7-siemens` | Siemens S7-1500, S7-1200 and S7-300 CPUs on S7comm, with the CPU's OPC UA server | Connect to Siemens PLCs with an S7 driver or over OPC UA | [Factory Sim Siemens S7 (OPC UA)](https://marketplace.fuuz.com/apps/factory-sim-siemens-s7-opc-ua) | [Factory Sim Siemens S7 (OPC UA) Package](https://marketplace.fuuz.com/apps/factory-pkg-siemens-s7-opc-ua) |
| `omron-nx` | An Omron NX / NJ / CP2E flow wrapper cell with checkweigher and reject gate (OPC UA + Modbus TCP) | Packaging machine data from Omron controllers | [Factory Sim Omron Flow Wrapper](https://marketplace.fuuz.com/apps/factory-sim-omron-flow-wrapper) | [Factory Sim Omron Flow Wrapper Package](https://marketplace.fuuz.com/apps/factory-pkg-omron-flow-wrapper) |
| `modbus-distillery` | A Kentucky bourbon distillery on one Modbus TCP PLC, grain mill to bottling | A full process plant on plain Modbus registers | [Factory Sim Distillery](https://marketplace.fuuz.com/apps/factory-sim-distillery) | [Factory Sim Distillery Package](https://marketplace.fuuz.com/apps/factory-pkg-distillery) |
| `modbus-energy` | Energy meters and a drive with the vendors' own register maps | Energy monitoring and drive data over Modbus | [Factory Sim Energy (Meters + Drive)](https://marketplace.fuuz.com/apps/factory-sim-energy-meters-drive) | [Factory Sim Energy (Meters + Drive) Package](https://marketplace.fuuz.com/apps/factory-pkg-energy-meters-drive) |
| `modbus-fanuc-robot` | A FANUC R-30iB Plus robot controller (SNPX, Modbus TCP) running pick-and-place | Robot status, UOP signals and alarms | [Factory Sim FANUC Robot (Modbus TCP)](https://marketplace.fuuz.com/apps/factory-sim-fanuc-robot-modbus-tcp) | [Factory Sim FANUC Robot (Modbus TCP) Package](https://marketplace.fuuz.com/apps/factory-pkg-fanuc-robot-modbus-tcp) |
| `bms-building` | A two-floor office and light-assembly building: air handlers, zones, plant, lighting, meters (Modbus TCP + OPC UA) | Building and facilities data next to production | [Factory Sim Building Management](https://marketplace.fuuz.com/apps/factory-sim-building-management) | [Factory Sim Building Management Package](https://marketplace.fuuz.com/apps/factory-pkg-building-management) |
| `ai-datacenter` | An AI pod: 4 liquid-cooled NVIDIA GB200 NVL72 racks, CDUs, CRAHs, UPS and PUE | Data center power and cooling, where one failure shows everywhere | [Factory Sim AI Data Center](https://marketplace.fuuz.com/apps/factory-sim-ai-data-center) | [Factory Sim AI Data Center Package](https://marketplace.fuuz.com/apps/factory-pkg-ai-data-center) |
| `mqtt-factory` | A factory of 10 devices publishing Sparkplug B, UNS JSON and VDA 5050 | MQTT, Sparkplug B and a Unified Namespace. Bootcamp course 6 | [Factory Sim MQTT Factory](https://marketplace.fuuz.com/apps/factory-sim-mqtt-factory) | [Factory Sim MQTT Factory Package](https://marketplace.fuuz.com/apps/factory-pkg-mqtt-factory) |
| `mqtt-auto-plant` | A vehicle assembly plant feeding a UNS and Sparkplug B from its own broker | An OEM-style Unified Namespace with andon, line states and VINs | [Factory Sim Auto Assembly Plant](https://marketplace.fuuz.com/apps/factory-sim-auto-assembly-plant) | [Factory Sim Auto Assembly Plant Package](https://marketplace.fuuz.com/apps/factory-pkg-auto-assembly-plant) |
| `mqtt-amr-fleet` | Ten autonomous mobile robots (VDA 5050 over MQTT) and their fleet manager's REST API | Intralogistics: robot state, missions and fleet KPIs | [Factory Sim AMR Fleet](https://marketplace.fuuz.com/apps/factory-sim-amr-fleet) | [Factory Sim AMR Fleet Package](https://marketplace.fuuz.com/apps/factory-pkg-amr-fleet) |
| `mtconnect-cnc` | CNC machines served as MTConnect agents | Machine monitoring on MTConnect, which Fuuz reads with flows | [Factory Sim MTConnect CNCs](https://marketplace.fuuz.com/apps/factory-sim-mtconnect-cncs) | [Factory Sim MTConnect CNCs Package](https://marketplace.fuuz.com/apps/factory-pkg-mtconnect-cncs) |
| `openprotocol-torque` | A wheel-hub fastening station: a nutrunner on an Open Protocol torque controller | Bolt-by-bolt torque traceability tied to the VIN | [Factory Sim Torque Station (Open Protocol)](https://marketplace.fuuz.com/apps/factory-sim-torque-station-open-protocol) | [Factory Sim Torque Station (Open Protocol) Package](https://marketplace.fuuz.com/apps/factory-pkg-torque-station-open-protocol) |
| `i3x-packaging` | A CESMII i3X 1.0 server over a bottling and packaging line | Contextualized data from an i3X platform: types, hierarchy, relationships | [Factory Sim i3X Packaging Line](https://marketplace.fuuz.com/apps/factory-sim-i3x-packaging-line) | [Factory Sim i3X Packaging Line Package](https://marketplace.fuuz.com/apps/factory-pkg-i3x-packaging-line) |
| `historian` | A QuestDB historian holding four weeks of history from three of the plants | Read history from and write values to an on-premise historian. Bootcamp course 4 | [Factory Sim Historian](https://marketplace.fuuz.com/apps/factory-sim-historian) | [Factory Sim Historian Package](https://marketplace.fuuz.com/apps/factory-pkg-historian) |
| `zpl-printer` | A 4-inch industrial thermal label printer on raw TCP 9100 that shows what it printed | Design and print labels from Fuuz. Bootcamp course 1 | [Factory Sim ZPL Printer](https://marketplace.fuuz.com/apps/factory-sim-zpl-printer) | [Factory Sim Labels Package](https://marketplace.fuuz.com/apps/factory-pkg-zpl-printer) |
| `sap-ecc` | SAP ECC 6.0 with real BAPI and RFC interfaces and persistent data | ERP integration over BAPIs: orders, confirmations, goods movements | [Factory Sim SAP ECC](https://marketplace.fuuz.com/apps/factory-sim-sap-ecc) | [Factory Sim SAP ECC Package](https://marketplace.fuuz.com/apps/factory-pkg-sap-ecc) |
| `sap-s4hana` | On-premise S/4HANA over SAP Gateway: the released `API_*` OData services, with embedded EWM | Push and pull orders and confirmations with S/4HANA. Bootcamp courses 3 and 11 | [Factory Sim SAP S/4HANA](https://marketplace.fuuz.com/apps/factory-sim-sap-s4hana) | [Factory Sim SAP S-4HANA Package](https://marketplace.fuuz.com/apps/factory-pkg-sap-s4hana) |
| `sap-odata-mock` | An ECC with SAP Gateway serving production orders over OData V2 | The SAP OData path in Fuuz without an SAP system | [Factory Sim SAP OData](https://marketplace.fuuz.com/apps/factory-sim-sap-odata-mock) | none (use your own flows) |

Each simulator's page (its Connect to Fuuz steps, tags, alarms and scenarios) opens at `http://localhost:<port>`
once it is installed; the installer prints each address.

## Support

Fuuz: https://www.fuuz.com. These simulators are for development, demos and training, not for production use.
