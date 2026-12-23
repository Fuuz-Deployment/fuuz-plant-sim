# The Fuuz package's flows (InfluxDB)

The historian's Fuuz package, **Plant Sim Historian**, is the `.fuuz`
file in the simulator's folder, where the fuuz-sim app finds it. This folder holds its InfluxDB flows as source, and the script that writes them into the package:

- [flows.mjs](flows.mjs): the HTTP Client device's configuration and the "call" transform of each System flow
  (`simsHistorianTags`, `History`, `Latest`, `Events`, `Query`, `Write`), in JSONata, for the InfluxDB 3 HTTP API.
- [influx-package.mjs](influx-package.mjs): edits those records inside a `.fuuz` and repacks it, nothing else.

Make a new package version (on the computer that has the SDK checked out):

```
node fuuz/influx-package.mjs --in "Plant Sim Historian@0.1.0.fuuz" --out <tmp> --sdk <factory-sim-sdk>/sdk/tools/package-retarget.mjs
node <factory-sim-sdk>/sdk/tools/package-retarget.mjs --in "<tmp>/Plant Sim Historian@0.1.0.fuuz" --version 0.2.0 --map 172.30.0.124:9000=host.docker.internal:9124 --out .
```

`npm run test:e2e` runs every flow against a real InfluxDB 3 Core (test/flows.mjs).
