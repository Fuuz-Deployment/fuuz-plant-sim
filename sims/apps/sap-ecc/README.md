# Factory Sim SAP ECC

An SAP ECC 6.0 system the way an integration meets it: production orders, stock, confirmations and goods movements behind the real BAPI and RFC function module interfaces, over classic RFC and RFC over SOAP.

This is the **SAP ECC 6.0** simulator (`sap-ecc`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7121, 8121, 3321, and has its page at http://localhost:7121.

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator: pick **SAP ECC 6.0** in the setup wizard and turn it on in the dashboard. Its page is
http://localhost:7121; RFC over SOAP is on http://localhost:8121 and classic RFC on port 3321. The Fuuz device
gateway (`sims-gateway`) runs in Docker and reaches it on the host at `host.docker.internal`.

### Run from source (for developers)

Node.js 22.18 or later (it runs the TypeScript sources directly):

```
npm ci
PRESET=ecc-plant-1000 UI_PORT=7121 PROTOCOL_PORT=8121 RFC_PORT=3321 npm start
npm test
```

[SIMULATOR.md](SIMULATOR.md) lists the variables it reads and the defaults without them.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim SAP ECC** (the `.fuuz` in this folder), into the same tenant: copy its
   install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. Each suite release ships it. It is built on the suite's shared core ([sims/core](../../core)).
