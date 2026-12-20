# Factory Sim ControlLogix EtherNet-IP

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, [Factory Sim ControlLogix EtherNet-IP Package](https://marketplace.fuuz.com/apps/factory-pkg-controllogix-ethernet-ip) ([repo](https://github.com/Fuuz-Deployment/factory-pkg-controllogix-ethernet-ip)).

An Allen-Bradley ControlLogix 5580 on EtherNet/IP: tags, UDTs, program-scoped tags.

This is the **Allen-Bradley ControlLogix (EtherNet/IP)** simulator (`enip-logix`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks EtherNet/IP on port 44818 of two addresses of its own (198.18.0.31 and
198.18.0.32, one per controller), and has its own web pages at http://localhost:7031 and http://localhost:7032
to watch it run and inject faults. Nothing is installed into Fuuz from here: that is Part 2.

## How the two parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | Your computer, in the fuuz-sim app | [Factory Sim ControlLogix EtherNet-IP](https://marketplace.fuuz.com/apps/factory-sim-controllogix-ethernet-ip) |
| Part 2 | Its Fuuz package: 2 devices, 8 device subscriptions, 4 data flows and 2 screens | Your Fuuz tenant | [Factory Sim ControlLogix EtherNet-IP Package](https://marketplace.fuuz.com/apps/factory-pkg-controllogix-ethernet-ip) |
| Suite | The fuuz-sim app (setup wizard, dashboard, MCP server) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come from
the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator: pick
**ControlLogix** in the setup wizard and turn it on in the dashboard. The ControlLogix 5580's page is at
http://localhost:7031 and the CompactLogix 5380's at http://localhost:7032. The installer is not released yet.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install [Factory Sim ControlLogix EtherNet-IP Package](https://marketplace.fuuz.com/apps/factory-pkg-controllogix-ethernet-ip) into the same tenant from the Fuuz Marketplace.
3. Give yourself the **Plant Simulators** role, then open **ControlLogix Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This repo holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it from source. `install/sim.json` tells the fuuz-sim app its ports, the environment it starts it
with and its Fuuz package. Running the `sim` workflow on main with **release** ticked (or a `vX.Y.Z` tag matching
`package.json`) runs the tests and publishes the release (its `sim.json` and the Fuuz package) that the fuuz-sim app
installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).

### Two controllers in one process

The simulator is two controllers, a ControlLogix 5580 and a CompactLogix 5380. [src/launch.mjs](src/launch.mjs)
(`npm start`, what the fuuz-sim app runs) starts both in one process, each with its own ports and saved settings:

| Variable | Meaning |
|---|---|
| `INSTANCES` | the controllers, by id: `l83e,l330er`. Without it, one controller from the plain environment |
| `<ID>_<NAME>` | `NAME` for that controller only, e.g. `L330ER_PRESET`, `L330ER_UI_PORT`, `L330ER_PROTOCOL_PORT` (id upper-case) |
| `STATE_FILE` | each controller saves to `<id>/config.json` in this file's folder (default `.data/`) |

The first controller takes `UI_PORT`; every other controller needs its own `<ID>_UI_PORT`. Everything else
(the core's variables) is shared unless `<ID>_` overrides it. [install/sim.json](install/sim.json) `env` holds the
values the fuuz-sim app uses:

| Controller | Preset | UI | EtherNet/IP (TCP and UDP) | Fuuz devices |
|---|---|---|---|---|
| `l83e` | `ab-1756-l83e` | 7031 (`UI_PORT`) | 198.18.0.31:44818 (`L83E_BIND_HOST`) | `simsLogixL83e`, `simsLogixL83eSlow` |
| `l330er` | `ab-5069-l330er` | 7032 | 198.18.0.32:44818 (`L330ER_BIND_HOST`) | none in the package |

Each controller's `ADVERTISE_IP` (what ListIdentity reports) and `ADVERTISE_HOST` (the address on its Device page)
are its own address.

### The controllers' IP addresses

The Fuuz EtherNet/IP driver (`ethernetIpPlc`) takes a controller's IP address and slot, with no host name and no
port: it always dials `<ip>:44818`. So each controller listens on 44818 of an address of its own, and the package's
devices name that address: the L83E is `198.18.0.31`, the L330ER `198.18.0.32`. These are in 198.18.0.0/15, a
block set aside for network testing (RFC 2544) that home and office networks don't use, so they can't clash with
your network or with Docker's `plant-floor` network (172.30.0.0/24). The Fuuz gateway runs in Docker and reaches
them through the host, like any address of the computer.

The addresses go on the computer's own loopback interface, not on a network adapter. Adding them needs
administrator rights. To run the simulator from source, add them once:

| OS | Add (administrator) | Remove | After a restart |
|---|---|---|---|
| Windows | `New-NetIPAddress -InterfaceAlias 'Loopback Pseudo-Interface 1' -IPAddress 198.18.0.31 -PrefixLength 32 -SkipAsSource $true` (PowerShell as administrator; again for 198.18.0.32) | `Remove-NetIPAddress -IPAddress 198.18.0.31 -Confirm:$false` | kept |
| macOS | `sudo ifconfig lo0 alias 198.18.0.31/32` (again for 198.18.0.32) | `sudo ifconfig lo0 -alias 198.18.0.31` | gone: add them again |
| Linux | `sudo ip addr add 198.18.0.31/32 dev lo` (again for 198.18.0.32) | `sudo ip addr del 198.18.0.31/32 dev lo` | gone: add them again |

Without its address a controller does not start; the error names the address to add.
