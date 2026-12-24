# Factory Sim Omron Flow Wrapper

An Omron NX / NJ / CP2E flow wrapper cell with checkweigher and reject gate (OPC UA + Modbus TCP).

This is the **Omron NX / NJ / CP2E (OPC UA + Modbus TCP)** simulator (`omron-nx`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer under the fuuz-sim app, speaks its native protocol on ports 7045, 5545, 4945, 7046, 5546, and has its own web page at http://localhost:7045
to watch it run and inject faults. Its Fuuz package connects it to your tenant (below).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator on your computer: pick **Omron Flow Wrapper** in its setup wizard and turn it on in the dashboard, then
open it there or go to http://localhost:7045.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim Omron Flow Wrapper** (the `.fuuz` in this folder), into the same tenant:
   copy its install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**. It adds 3 devices, 10 device subscriptions, 4 data flows and 1 screen.
3. Give yourself the **Plant Simulators** role, then open **Omron Flow Wrapper Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. Each suite release ships it. It is built on the suite's shared core ([sims/core](../../core)).

## Run from source

For developers: Node.js 22.18 or newer (it runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` checks it). `npm ci`, then `npm start` (`node src/launch.ts`) runs the controllers named in
`INSTANCES`, or one controller from the plain environment (UI http://localhost:8080, Modbus TCP 502, OPC UA 4840).
`npm test` runs the tests (the Python ones also want `requirements.txt`). Environment variables and the two-controller
setup: [SIMULATOR.md](SIMULATOR.md#run). The fuuz-sim app starts it with the environment in
[install/sim.json](install/sim.json): NX102 on UI 7045, Modbus 5545, OPC UA 4945; CP2E on UI 7046, Modbus 5546.
