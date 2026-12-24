# The Fuuz package's flows (InfluxDB)

The historian's Fuuz package, **Plant Sim Historian**, is the `.fuuz`
file in the simulator's folder, where the fuuz-sim app finds it. This folder holds its InfluxDB flows as source, and the script that writes them into the package:

- [flows.mjs](flows.mjs): the HTTP Client device's configuration and the "call" transform of each System flow
  (`simsHistorianTags`, `History`, `Latest`, `Events`, `Query`, `Write`), in JSONata, for the InfluxDB 3 HTTP API.
- [influx-package.mjs](influx-package.mjs): edits those records inside a `.fuuz` and repacks it, nothing else.

After a change to flows.mjs, copy it to `sims/fuuz/historian/flows.mjs` and write it into the package. From `sims/`:

```
node fuuz/refresh-packages.mjs --note "<what changed>" historian
```

A changed flow and the package get a new version, everywhere the version is written. influx-package.mjs made 0.2.0 from
the QuestDB version, 0.1.0.

`npm run test:e2e` runs every flow against a real InfluxDB 3 Core (test/flows.mjs).
