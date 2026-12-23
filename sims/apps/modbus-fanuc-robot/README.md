# Factory Sim FANUC Robot (Modbus TCP)

A FANUC R-30iB Plus robot controller (SNPX, Modbus TCP) running pick-and-place.

This is the **FANUC robot (Modbus TCP)** simulator (`modbus-fanuc-robot`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7061, 5502, and has its own web page at http://localhost:7061
to watch it run and inject faults. Its Fuuz package connects it to your tenant (below).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator: pick **FANUC Robot (Modbus TCP)** in the setup wizard and turn it on in the dashboard. Its page is at
http://localhost:7061.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim FANUC Robot (Modbus TCP)** (the `.fuuz` in this folder), into the same
   tenant: copy its install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages ›
   Manual Installation › Install From URL**. It adds 1 device, 6 device subscriptions, 3 data flows and 1 screen.
3. Give yourself the **Plant Simulators** role, then open **FANUC Robot Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it from source. `install/sim.json` tells the fuuz-sim app its ports, the environment it starts it
with and its Fuuz package. Each suite release ships it. It is built on the suite's shared core
([sims/core](../../core)).
