# Template simulator

A complete app on the shared core with a toy protocol, so every core feature can be tried and the
pattern copied. Not a real device.

- **Protocol:** TCP, one command per line: `READ <tag>`, `WRITE <tag> <json>`, `LIST`, `IDENT`.
  Replies `OK …` or `ERR …`. Port 7000 from source (`PROTOCOL_PORT`), 7091 with its page on 7090 when Fuuz Kōjō starts it (`install/sim.json`).
- **Preset `example-device`:** a mixing skid with 14 tags covering every generator type, rate
  groups, limit alarms, a three-state model with a state alarm, three scenarios and a random fault.

```
node src/main.ts                                     # UI http://localhost:8080, protocol tcp://localhost:7000
printf 'READ Speed\nIDENT\n' | ncat localhost 7000   # or any TCP client
npm test                                             # end to end over TCP, faults included
```

## Start a new simulator from this folder

1. Copy this folder to `sims/apps/<id>` and add it to the workspaces in `sims/package.json`; then run `npm install` in `sims/`.
2. Rename the app: `id`, `title`, `short`, ports (`env.PROTOCOL_PORT` too) and bundles in `install/sim.json`, `name` in `package.json`.
3. Write the protocol in `src/server/`, the device in `presets/`, tests in `test/`.
4. If it has a Fuuz package, put its export here as `<Package Name>@<version>.fuuz` and name it in `install/sim.json`
   (`fuuz.package`, `fuuz.packageVersion`).
5. Set `version` in `package.json` and follow "Adding a simulator" in [install/README.md](../../install/README.md). The
   next suite release builds and ships it.
