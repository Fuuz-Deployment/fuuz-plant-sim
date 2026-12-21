# Factory Sim Omron Flow Wrapper

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, [Factory Sim Omron Flow Wrapper Package](https://marketplace.fuuz.com/apps/factory-pkg-omron-flow-wrapper) ([repo](https://github.com/Fuuz-Deployment/factory-pkg-omron-flow-wrapper)).

An Omron NX / NJ / CP2E flow wrapper cell with checkweigher and reject gate (OPC UA + Modbus TCP).

This is the **Omron NX / NJ / CP2E (OPC UA + Modbus TCP)** simulator (`omron-nx`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer under the fuuz-sim app, speaks its native protocol on ports 7045, 5545, 4945, 7046, 5546, and has its own web page at http://localhost:7045
to watch it run and inject faults. Nothing is installed into Fuuz from here: that is Part 2.

## How the two parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | The fuuz-sim app on your computer | [Factory Sim Omron Flow Wrapper](https://marketplace.fuuz.com/apps/factory-sim-omron-flow-wrapper) |
| Part 2 | Its Fuuz package: 3 devices, 7 device subscriptions, 3 data flows and 1 screen | Your Fuuz tenant | [Factory Sim Omron Flow Wrapper Package](https://marketplace.fuuz.com/apps/factory-pkg-omron-flow-wrapper) |
| Suite | The fuuz-sim app (installer, setup wizard, dashboard, MCP server) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come
from the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator on your computer:
pick **Omron Flow Wrapper** in its setup wizard and turn it on in the dashboard, then open it there or go to http://localhost:7045.
The installer is not released yet.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install [Factory Sim Omron Flow Wrapper Package](https://marketplace.fuuz.com/apps/factory-pkg-omron-flow-wrapper) into the same tenant from the Fuuz Marketplace.
3. Give yourself the **Plant Simulators** role, then open **Omron Flow Wrapper Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This repo holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the
device, its protocol and how to run it. A `vX.Y.Z` tag (matching `package.json`) runs the tests and
publishes the release (its `sim.json` and Fuuz package) that the fuuz-sim app installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).

## Run from source

For developers: Node.js 22.18 or newer (it runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` checks it). `npm ci`, then `npm start` (`node src/launch.ts`) runs the controllers named in
`INSTANCES`, or one controller from the plain environment (UI http://localhost:8080, Modbus TCP 502, OPC UA 4840).
`npm test` runs the tests (the Python ones also want `requirements.txt`). Environment variables and the two-controller
setup: [SIMULATOR.md](SIMULATOR.md#run). The fuuz-sim app starts it with the environment in
[install/sim.json](install/sim.json): NX102 on UI 7045, Modbus 5545, OPC UA 4945; CP2E on UI 7046, Modbus 5546.
