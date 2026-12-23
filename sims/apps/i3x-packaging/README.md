# Factory Sim i3X Packaging Line

A CESMII i3X 1.0 server over a bottling and packaging line.

This is the **i3X packaging line (CESMII i3X)** simulator (`i3x-packaging`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer under the fuuz-sim app, speaks its native protocol on ports 7071, 8071, and has its own web page at http://localhost:7071
to watch it run and inject faults. Its Fuuz package connects it to your tenant (below).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator on your computer: pick **i3X Packaging Line** in its setup wizard and turn it on in the dashboard, then
open it there or go to http://localhost:7071.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim i3X Packaging Line** (the `.fuuz` in this folder), into the same tenant:
   copy its install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**. It adds 3 devices, 1 device subscription, 5 data flows and 1 screen.
3. Give yourself the **Plant Simulators** role, then open **i3X Packaging Line Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. Each suite release ships it. It is built on the suite's shared core ([sims/core](../../core)).

## Run from source

For developers: Node.js 22.18 or newer (it runs the TypeScript in src/ directly; `npm run typecheck` in sims/ checks it).

```sh
npm ci
npm start        # node src/main.ts: UI http://localhost:8080, i3X http://localhost:8000/v1
npm test
```

It reads `UI_PORT` (default 8080), `PROTOCOL_PORT` (the i3X port, default 8000), `PRESET` (default
`packaging-line-3`), `STATE_FILE` (default `.data/config.json`), `I3X_AUTH_TOKEN`, `ADVERTISE_HOST` and
`ADVERTISE_PORT`. The fuuz-sim app starts it with the environment in [install/sim.json](install/sim.json): UI on
7071, i3X on 8071.
