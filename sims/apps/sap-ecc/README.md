# Factory Sim SAP ECC

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, listed separately.

An SAP ECC 6.0 system the way an integration meets it: production orders, stock, confirmations and goods movements behind the real BAPI and RFC function module interfaces, over classic RFC and RFC over SOAP.

This is the **SAP ECC 6.0** simulator (`sap-ecc`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7121, 8121, 3321, and has its page at http://localhost:7121.
Nothing is installed into Fuuz from here.

## How the parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | Your computer, in the fuuz-sim app | [Factory Sim SAP ECC](https://marketplace.fuuz.com/apps/factory-sim-sap-ecc) |
| Part 2 | Its Fuuz package | Your Fuuz tenant | Factory Sim SAP ECC Package (listed separately) |
| Suite | The fuuz-sim app (installer, setup wizard, dashboard) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come from
the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator: pick
**SAP ECC 6.0** in the setup wizard and turn it on in the dashboard. The installer is not released yet. Its page
is http://localhost:7121; RFC over SOAP is on http://localhost:8121 and classic RFC on port 3321. The Fuuz device
gateway (`sims-gateway`) runs in Docker and reaches it on the host at `host.docker.internal`.

### Run from source (for developers)

Node.js 22.18 or later (it runs the TypeScript sources directly):

```
npm ci
PRESET=ecc-plant-1000 UI_PORT=7121 PROTOCOL_PORT=8121 RFC_PORT=3321 npm start
npm test
```

[SIMULATOR.md](SIMULATOR.md) lists the variables it reads and the defaults without them.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install **Factory Sim SAP ECC Package** into the same tenant from the Fuuz Marketplace.

For development, demos and training, not for production use.

## The simulator's source

This repo is also the simulator itself: the source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its
protocol and how to run it. A `vX.Y.Z` tag (matching `package.json`) runs the tests and publishes the release that
the fuuz-sim app installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).
