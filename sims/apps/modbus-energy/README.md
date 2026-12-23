# Factory Sim Energy (Meters + Drive)

Energy meters and a drive with the vendors' own register maps.

This is the **Energy meters and drive (Modbus TCP)** simulator (`modbus-energy`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7065, 5565, 7066, 5566, and has its own web page at http://localhost:7065
to watch it run and inject faults. Its Fuuz package connects it to your tenant (below).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator: pick **Energy (Meters + Drive)** in the setup wizard and turn it on in the dashboard. The meters' page is
at http://localhost:7065 and the drive's at http://localhost:7066.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim Energy (Meters + Drive)** (the `.fuuz` in this folder), into the same
   tenant: copy its install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages ›
   Manual Installation › Install From URL**. It adds 2 devices, 13 device subscriptions, 3 data flows and 1 screen.
3. Give yourself the **Plant Simulators** role, then open **Energy Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it from source. `install/sim.json` tells the fuuz-sim app its ports, the environment it starts it
with and its Fuuz package. Each suite release ships it. It is built on the suite's shared core
([sims/core](../../core)).

### Two devices in one process

The simulator is two devices, the meters' Link150 gateway and the drive. [src/launch.ts](src/launch.ts)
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
