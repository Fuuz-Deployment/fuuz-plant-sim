# Factory Sim Historian

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, listed separately.

An on-premise plant historian: a real InfluxDB 3 Core already holding a day of 1-minute history from three simulated plants, plus 10 Hz edge data, that Fuuz reads and writes through the device gateway.

This is the **Plant historian (InfluxDB)** simulator (`historian`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app (Windows, macOS, Linux), serves InfluxDB's HTTP API (SQL, InfluxQL, line
protocol) on port 9124, and has its own page at http://localhost:7124 (status of the 10 Hz feeder on 7127).
Nothing is installed into Fuuz from here.

## How the parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | The fuuz-sim app on your computer | [Factory Sim Historian](https://marketplace.fuuz.com/apps/factory-sim-historian) |
| Part 2 | Its Fuuz package | Your Fuuz tenant | Factory Sim Historian Package (listed separately) |
| Suite | The fuuz-sim app and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The suite installs only the version Fuuz approved on this simulator's listing: the release has to come from the
approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator; pick it in the
setup wizard and turn it on in the dashboard. The installer is not released yet.

On its first start the historian downloads InfluxDB 3 Core from InfluxData (about 100 MB, checked against a pinned
SHA-256) into its data folder. InfluxData builds it for Windows x64, Linux x64 and arm64, and macOS on Apple silicon.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install **Factory Sim Historian Package** into the same tenant from the Fuuz Marketplace. Its device reaches the
   historian at `http://host.docker.internal:9124` (the gateway runs in Docker on the same computer).

For development, demos and training, not for production use.

## The simulator's source

This repo is also the simulator itself: the source and tests. See [SIMULATOR.md](SIMULATOR.md) for the historian,
its data and how to run it from source (`npm ci`, then `npm start`, Node 22.18 or later: it runs the TypeScript in `src/` directly). A `vX.Y.Z` tag (matching
`package.json`) runs the tests and publishes the release that the Factory Simulation Suite installs once Fuuz approves
the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).
