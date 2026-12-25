# Factory Sim Torque Station (Open Protocol)

A wheel-hub fastening station: a nutrunner on an Open Protocol torque controller.

This is the **Torque controller (Open Protocol)** simulator (`openprotocol-torque`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7101, 4545, and has its own web page at http://localhost:7101
to watch it run and inject faults. Its Fuuz package connects it to your tenant (below).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator: pick **Torque controller (Open Protocol)** in the setup wizard and turn it on in the dashboard. Its page
is http://localhost:7101 and Open Protocol is on `tcp://localhost:4545`. The Fuuz device gateway (`sims-gateway`)
runs in Docker and reaches it on the host at `tcp://host.docker.internal:4545`.

### Run from source (for developers)

Node.js 22.18 or later (it runs the TypeScript in `src/` directly; `npm test` type-checks first):

```
npm ci
PRESET=fastening-station UI_PORT=7101 npm start    # Open Protocol on 4545 (PROTOCOL_PORT)
npm test
```

Without `UI_PORT` the UI is on 8080. [SIMULATOR.md](SIMULATOR.md) lists the variables.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim Torque Station (Open Protocol)** (the `.fuuz` in this folder), into the
   same tenant: copy its install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz
   Packages › Manual Installation › Install From URL**. It adds 1 device, 1 device subscription, 6 data flows and 1
   screen.
3. Give yourself the **Plant Simulators Operator** role (**Plant Simulators** only looks: it cannot send commands), then open **Torque Station Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. Each suite release ships it. It is built on the suite's shared core ([sims/core](../../core)).
