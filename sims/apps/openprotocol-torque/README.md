# Factory Sim Torque Station (Open Protocol)

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, [Factory Sim Torque Station (Open Protocol) Package](https://marketplace.fuuz.com/apps/factory-pkg-torque-station-open-protocol) ([repo](https://github.com/Fuuz-Deployment/factory-pkg-torque-station-open-protocol)).

A wheel-hub fastening station: a nutrunner on an Open Protocol torque controller.

This is the **Torque controller (Open Protocol)** simulator (`openprotocol-torque`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7101, 4545, and has its own web page at http://localhost:7101
to watch it run and inject faults. Nothing is installed into Fuuz from here: that is Part 2.

## How the two parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | Your computer, in the fuuz-sim app | [Factory Sim Torque Station (Open Protocol)](https://marketplace.fuuz.com/apps/factory-sim-torque-station-open-protocol) |
| Part 2 | Its Fuuz package: 1 device, 1 device subscription, 6 data flows and 1 screen | Your Fuuz tenant | [Factory Sim Torque Station (Open Protocol) Package](https://marketplace.fuuz.com/apps/factory-pkg-torque-station-open-protocol) |
| Suite | The fuuz-sim app (installer, setup wizard, dashboard) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come from
the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator: pick
**Torque controller (Open Protocol)** in the setup wizard and turn it on in the dashboard. The installer is not
released yet. Its page is http://localhost:7101 and Open Protocol is on `tcp://localhost:4545`. The Fuuz device
gateway (`sims-gateway`) runs in Docker and reaches it on the host at `tcp://host.docker.internal:4545`.

### Run from source (for developers)

Node.js 22.18 or later (it runs the TypeScript in `src/` directly; `npm test` type-checks first):

```
npm ci
PRESET=fastening-station UI_PORT=7101 npm start    # Open Protocol on 4545 (PROTOCOL_PORT)
npm test
```

Without `UI_PORT` the UI is on 8080. [SIMULATOR.md](SIMULATOR.md) lists the variables.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install [Factory Sim Torque Station (Open Protocol) Package](https://marketplace.fuuz.com/apps/factory-pkg-torque-station-open-protocol) into the same tenant from the Fuuz Marketplace.
3. Give yourself the **Plant Simulators** role, then open **Torque Station Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This repo holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it. A `vX.Y.Z` tag (matching `package.json`) runs the tests and publishes the release that the
fuuz-sim app installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).
