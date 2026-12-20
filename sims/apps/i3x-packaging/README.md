# Factory Sim i3X Packaging Line

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, [Factory Sim i3X Packaging Line Package](https://marketplace.fuuz.com/apps/factory-pkg-i3x-packaging-line) ([repo](https://github.com/Fuuz-Deployment/factory-pkg-i3x-packaging-line)).

A CESMII i3X 1.0 server over a bottling and packaging line.

This is the **i3X packaging line (CESMII i3X)** simulator (`i3x-packaging`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer under the fuuz-sim app, speaks its native protocol on ports 7071, 8071, and has its own web page at http://localhost:7071
to watch it run and inject faults. Nothing is installed into Fuuz from here: that is Part 2.

## How the two parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | The fuuz-sim app on your computer | [Factory Sim i3X Packaging Line](https://marketplace.fuuz.com/apps/factory-sim-i3x-packaging-line) |
| Part 2 | Its Fuuz package: 3 devices, 1 device subscription, 5 data flows and 1 screen | Your Fuuz tenant | [Factory Sim i3X Packaging Line Package](https://marketplace.fuuz.com/apps/factory-pkg-i3x-packaging-line) |
| Suite | The fuuz-sim app (installer, setup wizard, dashboard, MCP server) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come
from the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator on your computer:
pick **i3X Packaging Line** in its setup wizard and turn it on in the dashboard, then open it there or go to http://localhost:7071.
The installer is not released yet.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install [Factory Sim i3X Packaging Line Package](https://marketplace.fuuz.com/apps/factory-pkg-i3x-packaging-line) into the same tenant from the Fuuz Marketplace.
3. Give yourself the **Plant Simulators** role, then open **i3X Packaging Line Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This repo holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the
device, its protocol and how to run it. A `vX.Y.Z` tag (matching `package.json`) runs the tests and
publishes the release (its `sim.json` and Fuuz package) that the fuuz-sim app installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).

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
