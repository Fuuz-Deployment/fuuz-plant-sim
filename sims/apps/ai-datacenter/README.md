# Factory Sim AI Data Center

An AI pod: 4 liquid-cooled NVIDIA GB200 NVL72 racks, CDUs, CRAHs, UPS and PUE.

This is the **AI data center (GB200 NVL72 pod)** simulator (`ai-datacenter`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on your
own computer in the fuuz-sim app, speaks its native protocol on ports 7081, 5581, 9481, 9491, 8481, 6881, and has its own web page at http://localhost:7081
to watch it run and inject faults. Its Fuuz package connects it to your tenant (below).

## Install the simulator

The fuuz-sim app (Fuuz Kōjō, from the [Factory Simulation
Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite)) for Windows, macOS and Linux runs this
simulator: pick **AI Data Center** in the setup wizard and turn it on in the dashboard, then open it there or go to
http://localhost:7081.

## Connect it to Fuuz

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install its Fuuz package, **Plant Sim AI Data Center** (the `.fuuz` in this folder), into the same tenant: copy
   its install URL from the fuuz-sim dashboard, and in Fuuz use **Package Management › Fuuz Packages › Manual
   Installation › Install From URL**. It adds 4 devices, 10 device subscriptions, 5 data flows and 1 screen.
3. Give yourself the **Plant Simulators** role, then open **AI Data Center Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This folder holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the device, its protocol
and how to run it from source. Each suite release ships it. It is built on the suite's shared core
([sims/core](../../core)).
