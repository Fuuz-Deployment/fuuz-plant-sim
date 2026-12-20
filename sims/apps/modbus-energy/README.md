# Factory Sim Energy (Meters + Drive)

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, [Factory Sim Energy (Meters + Drive) Package](https://marketplace.fuuz.com/apps/factory-pkg-energy-meters-drive) ([repo](https://github.com/Fuuz-Deployment/factory-pkg-energy-meters-drive)).

Energy meters and a drive with the vendors' own register maps.

This is the **Energy meters and drive (Modbus TCP)** simulator (`modbus-energy`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7065, 5565, 7066, 5566, and has its own web page at http://localhost:7065
to watch it run and inject faults. Nothing is installed into Fuuz from here: that is Part 2.

## How the two parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | Your computer, in the fuuz-sim app | [Factory Sim Energy (Meters + Drive)](https://marketplace.fuuz.com/apps/factory-sim-energy-meters-drive) |
| Part 2 | Its Fuuz package: 2 devices, 13 device subscriptions, 3 data flows and 1 screen | Your Fuuz tenant | [Factory Sim Energy (Meters + Drive) Package](https://marketplace.fuuz.com/apps/factory-pkg-energy-meters-drive) |
| Suite | The fuuz-sim app (setup wizard, dashboard, MCP server) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come from
the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator: pick
**Energy (Meters + Drive)** in the setup wizard and turn it on in the dashboard. The meters' page is at
http://localhost:7065 and the drive's at http://localhost:7066. The installer is not released yet.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install [Factory Sim Energy (Meters + Drive) Package](https://marketplace.fuuz.com/apps/factory-pkg-energy-meters-drive) into the same tenant from the Fuuz Marketplace.
3. Give yourself the **Plant Simulators** role, then open **Energy Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This repo holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it from source. `install/sim.json` tells the fuuz-sim app its ports, the environment it starts it
with and its Fuuz package. Running the `sim` workflow on main with **release** ticked (or a `vX.Y.Z` tag matching
`package.json`) runs the tests and publishes the release (its `sim.json` and the Fuuz package) that the fuuz-sim app
installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).

### Two devices in one process

The simulator is two devices, the meters' Link150 gateway and the drive. [src/launch.mjs](src/launch.mjs)
(`npm start`, what the fuuz-sim app runs) starts both in one process, each with its own ports and saved settings:

| Variable | Meaning |
|---|---|
| `INSTANCES` | the devices, by id: `msb1,drive`. Without it, one device from the plain environment |
| `<ID>_<NAME>` | `NAME` for that device only, e.g. `DRIVE_PRESET`, `DRIVE_UI_PORT`, `MSB1_PROTOCOL_PORT` (id upper-case, `-` as `_`) |
| `STATE_FILE` | each device saves to `<id>/config.json` in this file's folder (default `.data/`) |

The first device takes `UI_PORT`; every other device needs its own `<ID>_UI_PORT`. Everything
else (`ADVERTISE_HOST`, the core's variables) is shared. [install/sim.json](install/sim.json) `env` holds the values
the fuuz-sim app uses:

| Device | Preset | UI | Modbus TCP |
|---|---|---|---|
| `msb1` | `schneider-link150-pm5560` | 7065 (`UI_PORT`) | 5565 |
| `drive` | `abb-acs880-fena21` | 7066 | 5566 |
