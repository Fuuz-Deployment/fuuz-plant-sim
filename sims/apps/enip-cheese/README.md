# Factory Sim Cheese Plant

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, [Factory Sim Cheese Plant Package](https://marketplace.fuuz.com/apps/factory-pkg-cheese-plant) ([repo](https://github.com/Fuuz-Deployment/factory-pkg-cheese-plant)).

A cheese make room run by one ControlLogix.

This is the **Cheese plant (ControlLogix EtherNet/IP)** simulator (`enip-cheese`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks EtherNet/IP on port 44818 of an address of its own (198.18.0.92), and
has its own web page at http://localhost:7092 to watch it run and inject faults. Nothing is installed into Fuuz from here: that is Part 2.

## How the two parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | Your computer, in the fuuz-sim app | [Factory Sim Cheese Plant](https://marketplace.fuuz.com/apps/factory-sim-cheese-plant) |
| Part 2 | Its Fuuz package: 1 device, 18 device subscriptions, 3 data flows and 1 screen | Your Fuuz tenant | [Factory Sim Cheese Plant Package](https://marketplace.fuuz.com/apps/factory-pkg-cheese-plant) |
| Suite | The fuuz-sim app (setup wizard, dashboard, MCP server) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come from
the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator: pick
**Cheese Plant** in the setup wizard and turn it on in the dashboard. Its page is at http://localhost:7092. The
installer is not released yet.

## The controller's IP address

The Fuuz EtherNet/IP driver (`ethernetIpPlc`) takes a controller's IP address and slot, with no host name and no
port: it always dials `<ip>:44818`. So the cheese plant's controller listens on 44818 of an address of its own,
`198.18.0.92`, and the package's device names that address. It is in 198.18.0.0/15, a block set aside for network
testing (RFC 2544) that home and office networks don't use, so it can't clash with your network or with Docker's
`plant-floor` network (172.30.0.0/24). The Fuuz gateway runs in Docker and reaches it through the host, like any
address of the computer.

The address goes on the computer's own loopback interface, not on a network adapter. Adding it needs administrator
rights. To run the simulator from source, add it once:

| OS | Add (administrator) | Remove | After a restart |
|---|---|---|---|
| Windows | `New-NetIPAddress -InterfaceAlias 'Loopback Pseudo-Interface 1' -IPAddress 198.18.0.92 -PrefixLength 32 -SkipAsSource $true` (PowerShell as administrator) | `Remove-NetIPAddress -IPAddress 198.18.0.92 -Confirm:$false` | kept |
| macOS | `sudo ifconfig lo0 alias 198.18.0.92/32` | `sudo ifconfig lo0 -alias 198.18.0.92` | gone: add it again |
| Linux | `sudo ip addr add 198.18.0.92/32 dev lo` | `sudo ip addr del 198.18.0.92/32 dev lo` | gone: add it again |

Without the address the simulator does not start; the error names the address to add.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install [Factory Sim Cheese Plant Package](https://marketplace.fuuz.com/apps/factory-pkg-cheese-plant) into the same tenant from the Fuuz Marketplace.
3. Give yourself the **Plant Simulators** role, then open **Cheese Plant Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This repo holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it from source. `install/sim.json` tells the fuuz-sim app its ports, the environment it starts it
with (`BIND_HOST`, `ADVERTISE_IP` and `ADVERTISE_HOST` all 198.18.0.92) and its Fuuz package. Running the `sim`
workflow on main with **release** ticked (or a `vX.Y.Z` tag matching `package.json`) runs the tests and publishes
the release (its `sim.json` and the Fuuz package) that the fuuz-sim app installs once Fuuz approves the version on
the marketplace. It is built on the [Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).
