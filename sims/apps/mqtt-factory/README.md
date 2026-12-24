# Factory Sim MQTT Factory

A factory of 10 devices publishing Sparkplug B, UNS JSON and VDA 5050.

This is the **MQTT factory (Sparkplug B, UNS)** simulator (`mqtt-factory`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer under the fuuz-sim app, publishes to the shared MQTT broker (localhost:1883), and has its own web page at http://localhost:7051
to watch it run and inject faults. Its Fuuz package connects it to your tenant (below).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator on your computer: pick **MQTT Factory** in its setup wizard and turn it on in the dashboard, then open it
there or go to http://localhost:7051.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim MQTT Factory** (the `.fuuz` in this folder), into the same tenant: copy its
   install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**. It adds 1 device, 2 device subscriptions, 3 data flows and 1 screen.
3. Give yourself the **Plant Simulators** role, then open **MQTT Factory Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. Each suite release ships it. It is built on the suite's shared core ([sims/core](../../core)).

## Run from source

For developers: Node.js 22.18 or newer (it runs the TypeScript in `src/` directly). `npm ci`, then
`npm start` (`node src/main.ts`): UI http://localhost:8080, publishing to `BROKER_URL` (default
`mqtt://localhost:1883`, the suite's shared broker). `npm test` type-checks, then runs the tests against an
in-process broker. Environment variables: [SIMULATOR.md](SIMULATOR.md#run). The fuuz-sim app starts it with the
environment in [install/sim.json](install/sim.json), UI on 7051, after the shared broker.

The simulator keeps its config and the Sparkplug `bdSeq` counter in its data folder (`config.json` at `STATE_FILE`,
`bdseq.json` next to it). Keep the folder across upgrades so a new session never reuses a `bdSeq`; loading a preset or
resetting the config does not reset the counter. SIMULATOR.md describes the session, command, quality,
report-by-exception and UNS tombstone rules.
