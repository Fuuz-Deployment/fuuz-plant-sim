# Factory Sim SAP S/4HANA

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, listed separately.

An on-premise SAP S/4HANA the way an integration sees it over SAP Gateway: the released OData V2 APIs for production orders, confirmations, products, stock, goods movements and work centers, with embedded EWM warehouse tasks and deliveries.

This is the **SAP S/4HANA** simulator (`sap-s4hana`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7123, 8123, and has its page at http://localhost:7123.
Nothing is installed into Fuuz from here.

## How the parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | Your computer, in the fuuz-sim app | [Factory Sim SAP S/4HANA](https://marketplace.fuuz.com/apps/factory-sim-sap-s4hana) |
| Part 2 | Its Fuuz package | Your Fuuz tenant | Factory Sim SAP S/4HANA Package (listed separately) |
| Suite | The fuuz-sim app (installer, setup wizard, dashboard) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come from
the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator: pick
**SAP S/4HANA** in the setup wizard and turn it on in the dashboard. The installer is not released yet. Its page is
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

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install **Factory Sim SAP S/4HANA Package** into the same tenant from the Fuuz Marketplace.

For development, demos and training, not for production use.

## The simulator's source

This repo is also the simulator itself: the source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its
protocol and how to run it. A `vX.Y.Z` tag (matching `package.json`) runs the tests and publishes the release that
the fuuz-sim app installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).
