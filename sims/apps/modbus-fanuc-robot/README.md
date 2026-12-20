# Factory Sim FANUC Robot (Modbus TCP)

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, [Factory Sim FANUC Robot (Modbus TCP) Package](https://marketplace.fuuz.com/apps/factory-pkg-fanuc-robot-modbus-tcp) ([repo](https://github.com/Fuuz-Deployment/factory-pkg-fanuc-robot-modbus-tcp)).

A FANUC R-30iB Plus robot controller (SNPX, Modbus TCP) running pick-and-place.

This is the **FANUC robot (Modbus TCP)** simulator (`modbus-fanuc-robot`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7061, 5502, and has its own web page at http://localhost:7061
to watch it run and inject faults. Nothing is installed into Fuuz from here: that is Part 2.

## How the two parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | Your computer, in the fuuz-sim app | [Factory Sim FANUC Robot (Modbus TCP)](https://marketplace.fuuz.com/apps/factory-sim-fanuc-robot-modbus-tcp) |
| Part 2 | Its Fuuz package: 1 device, 6 device subscriptions, 3 data flows and 1 screen | Your Fuuz tenant | [Factory Sim FANUC Robot (Modbus TCP) Package](https://marketplace.fuuz.com/apps/factory-pkg-fanuc-robot-modbus-tcp) |
| Suite | The fuuz-sim app (setup wizard, dashboard, MCP server) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come from
the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator: pick
**FANUC Robot (Modbus TCP)** in the setup wizard and turn it on in the dashboard. Its page is at http://localhost:7061. The
installer is not released yet.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install [Factory Sim FANUC Robot (Modbus TCP) Package](https://marketplace.fuuz.com/apps/factory-pkg-fanuc-robot-modbus-tcp) into the same tenant from the Fuuz Marketplace.
3. Give yourself the **Plant Simulators** role, then open **FANUC Robot Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This repo holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it from source. `install/sim.json` tells the fuuz-sim app its ports, the environment it starts it
with and its Fuuz package. Running the `sim` workflow on main with **release** ticked (or a `vX.Y.Z` tag matching
`package.json`) runs the tests and publishes the release (its `sim.json` and the Fuuz package) that the fuuz-sim app
installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).
