# Factory Sim MTConnect CNCs

CNC machines served as MTConnect agents.

This is the **CNC machines (MTConnect)** simulator (`mtconnect-cnc`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer under the fuuz-sim app, speaks its native protocol on ports 7021, 5021, 7022, 5022, 7023, 5023, 7024, 5024, and has its own web page at http://localhost:7021
to watch it run and inject faults. Its Fuuz package connects it to your tenant (below).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator on your computer: pick **MTConnect CNCs** in its setup wizard and turn it on in the dashboard, then open
it there or go to http://localhost:7021.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim MTConnect CNCs** (the `.fuuz` in this folder), into the same tenant: copy
   its install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**. It adds 6 devices, 4 device subscriptions, 9 data flows and 4 screens.
3. Give yourself the **Plant Simulators** role, then open **FANUC Lathe Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. Each suite release ships it. It is built on the suite's shared core ([sims/core](../../core)).

## Run from source

For developers: Node.js 22.18 or newer (it runs the TypeScript in `src/` directly, and `npm run typecheck` in `sims/` type-checks it). `npm ci`, then `npm start` (`node src/launch.ts`) runs the machines named in
`INSTANCES`, or one machine from the plain environment (preset `fanuc-0i-tf-lathe`: UI http://localhost:8080, agent
http://localhost:5000). `npm test` runs the tests. Environment variables and the four-machine setup:
[SIMULATOR.md](SIMULATOR.md#run). The fuuz-sim app starts it with the environment in
[install/sim.json](install/sim.json): agents on 5021-5024, pages on 7021-7024, all served by the built-in Node
agent.
