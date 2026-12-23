# Factory Sim Historian

An on-premise plant historian: a real InfluxDB 3 Core already holding a day of 1-minute history from three simulated plants, plus 10 Hz edge data, that Fuuz reads and writes through the device gateway.

This is the **Plant historian (InfluxDB)** simulator (`historian`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app (Windows, macOS, Linux), serves InfluxDB's HTTP API (SQL, InfluxQL, line
protocol) on port 9124, and has its own page at http://localhost:7124 (status of the 10 Hz feeder on 7127).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator; pick it in the setup wizard and turn it on in the dashboard.

On its first start the historian downloads InfluxDB 3 Core from InfluxData (about 100 MB, checked against a pinned
SHA-256) into its data folder. InfluxData builds it for Windows x64, Linux x64 and arm64, and macOS on Apple silicon.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim Historian** (the `.fuuz` in this folder), into the same tenant: copy its
   install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**. Its device reaches the historian at `http://host.docker.internal:9124` (the
   gateway runs in Docker on the same computer).

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the historian, its data and
how to run it from source (`npm ci`, then `npm start`, Node 22.18 or later: it runs the TypeScript in `src/`
directly). Each suite release ships it. It is built on the suite's shared core ([sims/core](../../core)).
