# Factory Sim AMR Fleet

Ten autonomous mobile robots (VDA 5050 over MQTT) and their fleet manager's REST API.

This is the **AMR fleet (VDA 5050 over MQTT)** simulator (`mqtt-amr-fleet`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on your
own computer in the fuuz-sim app, speaks its native protocol on ports 7053, 8053, and has its own web page at http://localhost:7053
to watch it run and inject faults. Its Fuuz package connects it to your tenant (below).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator: pick **AMR Fleet** in the setup wizard and turn it on in the dashboard, then open it there or go to
http://localhost:7053.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim AMR Fleet** (the `.fuuz` in this folder), into the same tenant: copy its
   install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**. It adds 2 devices, 6 device subscriptions, 6 data flows and 1 screen.
3. Give yourself the **Plant Simulators Operator** role (**Plant Simulators** only looks: it cannot request or cancel missions), then open **AMR Fleet Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it from source. Each suite release ships it. It is built on the suite's shared core
([sims/core](../../core)).
