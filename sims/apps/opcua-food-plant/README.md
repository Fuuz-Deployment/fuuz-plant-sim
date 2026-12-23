# Factory Sim OPC UA Food Plant

A fluid-milk dairy on OPC UA: silos, an HTST pasteurizer (a food-safety CCP), a PackML filling line with an MES interface (order download handshake, andon light, good count, heartbeat), CIP, refrigeration, utilities. 189 tags.

This is the **Food plant (OPC UA)** simulator (`opcua-food-plant`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer under the fuuz-sim app, speaks its native protocol on ports 7011, 4841, and has its own web page at http://localhost:7011
to watch it run and inject faults. Its Fuuz package connects it to your tenant (below).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator on your computer: pick **OPC UA Food Plant** in its setup wizard and turn it on in the dashboard, then
open it there or go to http://localhost:7011.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim OPC UA Food Plant** (the `.fuuz` in this folder), into the same tenant:
   copy its install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**. It adds 1 device, 11 device subscriptions, 3 data flows and 1 screen.
3. Give yourself the **Plant Simulators** role, then open **Food Plant Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. Each suite release ships it. It is built on the suite's shared core ([sims/core](../../core)).

## Run from source

For developers: Node.js 22.18 or newer (it runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` type-checks it). `npm ci`, then `npm start` (`node src/main.ts`): UI http://localhost:8080,
OPC UA `opc.tcp://localhost:4840/UA/FoodPlant`. `npm test` runs the end-to-end tests. Ports, environment variables
and the preset: [SIMULATOR.md](SIMULATOR.md#run). The fuuz-sim app starts it with the environment in
[install/sim.json](install/sim.json): UI on 7011, OPC UA on 4841.
