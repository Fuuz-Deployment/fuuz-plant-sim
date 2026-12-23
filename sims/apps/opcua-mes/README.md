# Factory Sim OPC UA MES

An on-premise MES over OPC UA: jobs on four work centers.

This is the **MES (OPC UA)** simulator (`opcua-mes`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7012, 4842, and has its own web page at http://localhost:7012
to watch it run and inject faults. Its Fuuz package connects it to your tenant (below).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator: pick **MES (OPC UA)** in the setup wizard and turn it on in the dashboard. The simulator's page is
http://localhost:7012, and OPC UA clients connect to `opc.tcp://localhost:4842/UA/MES`. The Fuuz device gateway
(`sims-gateway`) runs in Docker and reaches the simulator on the host at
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

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim OPC UA MES** (the `.fuuz` in this folder), into the same tenant: copy its
   install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**. It adds 1 device, 12 device subscriptions, 3 data flows and 1 screen.
3. Give yourself the **Plant Simulators** role, then open **MES Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. Each suite release ships it. It is built on the suite's shared core ([sims/core](../../core)).
