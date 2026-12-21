# Factory Sim MTConnect CNCs

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, [Factory Sim MTConnect CNCs Package](https://marketplace.fuuz.com/apps/factory-pkg-mtconnect-cncs) ([repo](https://github.com/Fuuz-Deployment/factory-pkg-mtconnect-cncs)).

CNC machines served as MTConnect agents.

This is the **CNC machines (MTConnect)** simulator (`mtconnect-cnc`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer under the fuuz-sim app, speaks its native protocol on ports 7021, 5021, 7022, 5022, 7023, 5023, 7024, 5024, and has its own web page at http://localhost:7021
to watch it run and inject faults. Nothing is installed into Fuuz from here: that is Part 2.

## How the two parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | The fuuz-sim app on your computer | [Factory Sim MTConnect CNCs](https://marketplace.fuuz.com/apps/factory-sim-mtconnect-cncs) |
| Part 2 | Its Fuuz package: 6 devices, 4 device subscriptions, 9 data flows and 4 screens | Your Fuuz tenant | [Factory Sim MTConnect CNCs Package](https://marketplace.fuuz.com/apps/factory-pkg-mtconnect-cncs) |
| Suite | The fuuz-sim app (installer, setup wizard, dashboard, MCP server) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come
from the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator on your computer:
pick **MTConnect CNCs** in its setup wizard and turn it on in the dashboard, then open it there or go to http://localhost:7021.
The installer is not released yet.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install [Factory Sim MTConnect CNCs Package](https://marketplace.fuuz.com/apps/factory-pkg-mtconnect-cncs) into the same tenant from the Fuuz Marketplace.
3. Give yourself the **Plant Simulators** role, then open **FANUC Lathe Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This repo holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the
device, its protocol and how to run it. A `vX.Y.Z` tag (matching `package.json`) runs the tests and
publishes the release (its `sim.json` and Fuuz package) that the fuuz-sim app installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).

## Run from source

For developers: Node.js 22.18 or newer (it runs the TypeScript in `src/` directly, and `npm run typecheck` in `sims/` type-checks it). `npm ci`, then `npm start` (`node src/launch.ts`) runs the machines named in
`INSTANCES`, or one machine from the plain environment (preset `fanuc-0i-tf-lathe`: UI http://localhost:8080, agent
http://localhost:5000). `npm test` runs the tests. Environment variables and the four-machine setup:
[SIMULATOR.md](SIMULATOR.md#run). The fuuz-sim app starts it with the environment in
[install/sim.json](install/sim.json): agents on 5021-5024, pages on 7021-7024, all served by the built-in Node
agent.
