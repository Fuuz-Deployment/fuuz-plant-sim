# Factory Sim SAP S/4HANA

An on-premise SAP S/4HANA the way an integration sees it over SAP Gateway: the released OData V2 APIs for production orders, confirmations, products, stock, goods movements and work centers, with embedded EWM warehouse tasks and deliveries.

This is the **SAP S/4HANA** simulator (`sap-s4hana`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7123, 8123, and has its page at http://localhost:7123.

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator: pick **SAP S/4HANA** in the setup wizard and turn it on in the dashboard. Its page is
http://localhost:7123 and the OData services are on http://localhost:8123. The Fuuz device gateway (`sims-gateway`)
runs in Docker and reaches them on the host at `http://host.docker.internal:8123`.

### Run from source (for developers)

Node.js 22.18 or later (it runs the TypeScript directly; the workspace `npm run typecheck` type-checks it):

```
npm ci
UI_PORT=7123 PROTOCOL_PORT=8123 npm start
npm test
```

Without those variables the UI is on 8080 and the OData services on 8000. [SIMULATOR.md](SIMULATOR.md) lists the
other variables.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim SAP S-4HANA** (the `.fuuz` in this folder), into the same tenant: copy its
   install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. Each suite release ships it. It is built on the suite's shared core ([sims/core](../../core)).
