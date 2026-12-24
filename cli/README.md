# plant-sim CLI

One command line for authoring plant types and driving a running sim. It is built for agents as
much as for people: every command takes `--json` and then prints exactly one JSON document, and the
exit code says what went wrong.

```bash
node cli/bin/plant-sim.mjs --help        # or: cd cli && npm link, then plant-sim --help
```

Needs Node 22 and `npm install` in `contracts/` (ajv). It has no dependencies of its own.

## Authoring (offline; reads the repo)
| Command | What |
|---|---|
| `ref` | levels, states, behaviour and process types (with their fields), expression roots and functions, sensor faults, every enum in the schemas. All of it is read from `contracts/`, so it cannot drift. |
| `schema archetype\|profile\|binding` | the JSON schema |
| `archetypes [--kind machine\|module] [--industry x]`, `archetype <id>` | the reusable machine and module types. Reuse before you write a new one. |
| `types`, `preview <plantType> [--size S\|M\|L] [--tags]` | plant types and their tag counts; a resolved plant (nodes, machines, failure modes) without starting the sim |
| `validate [--profile id]` | `contracts/validate.mjs`: schema plus semantic checks. Exit 1 on errors. |
| `lint [--profile id] [--strict]` | validate plus advice: size S under ~150 tags, every size under the sim's 2000 OPC UA sessions (the Fuuz gateway opens one per point). `--strict` fails on warnings. |
| `new plant <id> [--from <plantType>] [--name ".."]` | a starter plant (utilities area: compressor + chiller) or a copy of a shipped one, in `profiles/<id>/profile.json` |
| `new archetype <id> --from <archetype>` | a copy of an archetype to edit, in `profiles/_archetypes/<id>.json` |
| `profile <plantType>` | one plant type's profile document. `save` takes this output, with or without `--json`. |
| `save plant\|archetype <file.json\|->` | write a whole document under its id, then validate it. An invalid document is still saved, and the result lists why it will not run. |
| `delete plant\|archetype <id>` | remove one of your own; an archetype a plant still uses is refused |

`new` never overwrites without `--force`. `--root <dir>` (or `PLANT_SIM_ROOT`) points at another checkout.

**Shipped plants and archetypes are read-only** for `new --force`, `save` and `delete` (`READ_ONLY`). In a checkout those
are the ones git tracks (without git: the list in `src/shipped.json`; its test says when to update it). To change one, edit
its file, or pass `--shipped`. Over MCP they are always read-only.

### Custom plants (the fuuz-sim binary)
In the binary the catalogue is two folders: the shipped plants, then the user's own
(`<data>/plants/`, same layout: `profiles/<id>/profile.json`, `profiles/_archetypes/<id>.json`).
`new`, `save` and `delete` write only to the user's folder. A shipped plant or archetype cannot be
changed or deleted (`READ_ONLY`); copy it under a new id. A file in the user's folder that reuses a
shipped id is ignored and reported by `validate`. Paths in results start `custom:` for the user's
folder. `contracts/lib/resolve.mjs` `loadCatalog` takes the list of folders.

## MCP server
`plant-sim mcp` (or `fuuz-sim mcp` in the binary) serves the same commands as MCP tools over stdio:
`authoring_reference`, `list_archetypes`, `get_plant`, `create_plant`, `save_plant`,
`validate_plant`, `preview_plant`, `start_plant`, `inject_failure`, `get_machine` and the rest
(`src/mcp.mjs` `TOOLS`). Each tool returns the `--json` document of its command, so the CLI and the
tools cannot drift apart. Arguments are checked against each tool's schema first (`USAGE`), and calls run one at a
time in order. `plant-sim mcp` takes `--root` and `--api`. The server's instructions carry the authoring workflow, so a client needs
no skill file. `save_plant` takes the whole profile document, so a client without file access can
build a plant.

## Live (control API)
Default `http://localhost:4851`; `--api <url>` or `PLANT_SIM_API` overrides it.

| Command | Control API |
|---|---|
| `status` | `GET /health`, `GET /state` |
| `start <plantType> [--size M] [--seed n] [--time-factor x] [--no-wait]` | `POST /plant`, then waits until `/health` reports the plant |
| `speed <0.1-600>`, `pause`, `resume` | `POST /params` |
| `machine <code>` | `GET /machines/:code`; signals carry `quality`/`qualityName` |
| `inject <machine> <failureMode> [--start-p 0..1] [--pf-hours h] [--hold]`, `clear <machine> [mode]` | `POST /scenarios/inject\|clear` |
| `sensor-fault (--path p \| --machine m) --fault COMMS\|STALE\|FLATLINE\|DRIFT\|SPIKE\|COUNTER_RESET [--hold-sec n]` | `POST /sensor-fault`. The hold is in **sim** seconds. |
| `events [--machine m] [--since-seq n] [--limit n]`, `tags [--subscription A\|B\|none] [--format csv]` | `GET /events`, `GET /tags` |

## JSON contract
```json
{ "ok": true,  "command": "validate", "data": { "valid": true, "errors": [], "warnings": [{ "where": "…", "message": "…" }] } }
{ "ok": false, "command": "machine",  "error": { "code": "NOT_FOUND", "message": "unknown machine NOPE", "details": { "status": 404 } } }
```

| Exit | Meaning |
|---|---|
| 0 | ok |
| 1 | the plant is invalid (validate / lint) |
| 2 | usage: bad command, flag, value or unknown id. Nothing was sent to the sim. |
| 3 | the sim is not reachable |
| 4 | the sim answered with an error |
| 5 | file error (for example `new` would overwrite) |

## Tests
- `npm test`: the authoring commands against the repo and a scratch root, a custom folder over the shipped plants, the MCP server over stdio, and the live commands against a stub control API.
- `npm run e2e`: the real engine (needs `npm install` in `sim/`). It scaffolds a plant, starts the sim on ports 4950/4951, applies the plant at x600, injects a failure mode and a COMMS fault, and checks the results.

The agent workflow is in `.claude/skills/plant-sim-authoring/SKILL.md`.
