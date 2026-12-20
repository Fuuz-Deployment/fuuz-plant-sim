# Factory Sim ZPL Printer

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, listed separately.

A 4-inch industrial thermal transfer label printer on raw TCP: it renders every ZPL format it receives, keeps the last 50 labels and shows each one coming out of the printer, and a trainer can put it into paper out, ribbon out or head open.

This is the **ZPL label printer** simulator (`zpl-printer`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer in the fuuz-sim app, speaks its native protocol on ports 7126, 9126, and has its page at http://localhost:7126.
Nothing is installed into Fuuz from here.

## How the parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | Your computer, in the fuuz-sim app | [Factory Sim ZPL Printer](https://marketplace.fuuz.com/apps/factory-sim-zpl-printer) |
| Part 2 | Its Fuuz package | Your Fuuz tenant | Factory Sim ZPL Printer Package (listed separately) |
| Suite | The fuuz-sim app (installer, setup wizard, dashboard) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come from
the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator: pick
**ZPL label printer** in the setup wizard and turn it on in the dashboard. The installer is not released yet. Its
page is http://localhost:7126 and it takes ZPL on raw TCP port 9126. The Fuuz device gateway (`sims-gateway`) runs
in Docker and reaches the printer on the host at `host.docker.internal:9126`.

### Run from source (for developers)

Node.js 22.18 or later (it runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` type-checks it):

```
npm ci
PRESET=line-printer UI_PORT=7126 PROTOCOL_PORT=9126 npm start
npm test
```

Without those variables the UI is on 8080 and ZPL on 9100. [SIMULATOR.md](SIMULATOR.md) has the details.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install **Factory Sim ZPL Printer Package** into the same tenant from the Fuuz Marketplace.

For development, demos and training, not for production use.

## The simulator's source

This repo is also the simulator itself: the source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its
protocol and how to run it. A `vX.Y.Z` tag (matching `package.json`) runs the tests and publishes the release that
the fuuz-sim app installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).
