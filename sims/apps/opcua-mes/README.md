# Factory Sim OPC UA MES

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, [Factory Sim OPC UA MES Package](https://marketplace.fuuz.com/apps/factory-pkg-opc-ua-mes) ([repo](https://github.com/Fuuz-Deployment/factory-pkg-opc-ua-mes)).

An on-premise MES over OPC UA: jobs on four work centers.

This is the **MES (OPC UA)** simulator (`opcua-mes`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7012, 4842, and has its own web page at http://localhost:7012
to watch it run and inject faults. Nothing is installed into Fuuz from here: that is Part 2.

## How the two parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | Your computer, in the fuuz-sim app | [Factory Sim OPC UA MES](https://marketplace.fuuz.com/apps/factory-sim-opc-ua-mes) |
| Part 2 | Its Fuuz package: 1 device, 12 device subscriptions, 3 data flows and 1 screen | Your Fuuz tenant | [Factory Sim OPC UA MES Package](https://marketplace.fuuz.com/apps/factory-pkg-opc-ua-mes) |
| Suite | The fuuz-sim app (installer, setup wizard, dashboard) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come from
the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator: pick
**MES (OPC UA)** in the setup wizard and turn it on in the dashboard. The installer is not released yet. The
simulator's page is http://localhost:7012, and OPC UA clients connect to `opc.tcp://localhost:4842/UA/MES`.
The Fuuz device gateway (`sims-gateway`) runs in Docker and reaches the simulator on the host at
`opc.tcp://host.docker.internal:4842/UA/MES`.

### Run from source (for developers)

Node.js 22.18 or later (it runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` type-checks it):

```
npm ci
PRESET=mes-plant UI_PORT=7012 OPCUA_PORT=4842 npm start    # UI http://localhost:7012, OPC UA opc.tcp://localhost:4842/UA/MES
npm test
```

Without those variables it starts on UI port 8080 and OPC UA port 4840. [SIMULATOR.md](SIMULATOR.md) lists every
variable it reads.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install [Factory Sim OPC UA MES Package](https://marketplace.fuuz.com/apps/factory-pkg-opc-ua-mes) into the same tenant from the Fuuz Marketplace.
3. Give yourself the **Plant Simulators** role, then open **MES Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This repo holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. A `vX.Y.Z` tag (matching `package.json`) runs the tests and publishes the release that the
fuuz-sim app installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).
