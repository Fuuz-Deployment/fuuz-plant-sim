# Factory Sim SAP OData

An OData V2 service the way an ECC 6.0 with SAP Gateway serves it: production orders for plant 1000, on SAP's own open-source mock server, behind an SAP Gateway front door with logon and CSRF tokens.

This is the **SAP Gateway OData (production orders)** simulator (`sap-odata-mock`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 8122, and has its service metadata at http://localhost:8122/sap/opu/odata/sap/ZPP_PRODORD_SRV/$metadata.

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator: pick **SAP Gateway OData (production orders)** in the setup wizard and turn it on in the dashboard. The
service metadata is at http://localhost:8122/sap/opu/odata/sap/ZPP_PRODORD_SRV/$metadata.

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

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. Each suite release ships it. It is a front door around SAP's open-source mock server and does not use the suite's shared
core.
