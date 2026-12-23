# Factory Sim ZPL Printer

A 4-inch industrial thermal transfer label printer on raw TCP: it renders every ZPL format it receives, keeps the last 50 labels and shows each one coming out of the printer, and a trainer can put it into paper out, ribbon out or head open.

This is the **ZPL label printer** simulator (`zpl-printer`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7126, 9126, and has its page at http://localhost:7126.

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator: pick **ZPL label printer** in the setup wizard and turn it on in the dashboard. Its page is
http://localhost:7126 and it takes ZPL on raw TCP port 9126. The Fuuz device gateway (`sims-gateway`) runs in Docker
and reaches the printer on the host at `host.docker.internal:9126`.

### Run from source (for developers)

Node.js 22.18 or later (it runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` type-checks it):

```
npm ci
PRESET=line-printer UI_PORT=7126 PROTOCOL_PORT=9126 npm start
npm test
```

Without those variables the UI is on 8080 and ZPL on 9100. [SIMULATOR.md](SIMULATOR.md) has the details.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim Labels** (the `.fuuz` in this folder), into the same tenant: copy its
   install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. Each suite release ships it. It is built on the suite's shared core ([sims/core](../../core)).
