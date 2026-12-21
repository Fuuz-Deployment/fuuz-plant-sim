# Factory Sim SAP OData

**Part 1 of 2: the simulator.**

An OData V2 service the way an ECC 6.0 with SAP Gateway serves it: production orders for plant 1000, on SAP's own open-source mock server, behind an SAP Gateway front door with logon and CSRF tokens.

This is the **SAP Gateway OData (production orders)** simulator (`sap-odata-mock`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 8122, and has its service metadata at http://localhost:8122/sap/opu/odata/sap/ZPP_PRODORD_SRV/$metadata.
Nothing is installed into Fuuz from here.

## How the parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | Your computer, in the fuuz-sim app | [Factory Sim SAP OData](https://marketplace.fuuz.com/apps/factory-sim-sap-odata-mock) |
| Suite | The fuuz-sim app (installer, setup wizard, dashboard) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come from
the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator: pick
**SAP Gateway OData (production orders)** in the setup wizard and turn it on in the dashboard. The installer is not
released yet. The service metadata is at http://localhost:8122/sap/opu/odata/sap/ZPP_PRODORD_SRV/$metadata.

### Run from source (for developers)

Node.js 22.18 or later (it runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` type-checks it):

```
npm ci
PORT=8122 npm start
npm test
```

Without `PORT` it listens on 8000. [SIMULATOR.md](SIMULATOR.md) lists the other variables.

## Connect it to Fuuz

It has no Fuuz package. Pair the gateway once at http://localhost:5990 (it pairs as `sims-gateway`), add an HTTP
Client device on that gateway pointed at the simulator (`http://host.docker.internal:8122`: the gateway runs in
Docker, the simulator on the host), and call it from your own data flows. See
[SIMULATOR.md](SIMULATOR.md) for the service and its users.

For development, demos and training, not for production use.

## The simulator's source

This repo is also the simulator itself: the source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its
protocol and how to run it. A `vX.Y.Z` tag (matching `package.json`) runs the tests and publishes the release that
the fuuz-sim app installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).
