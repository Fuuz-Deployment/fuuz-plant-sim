# plant-sim

**Fuuz Kōjō** (the fuuz-sim app) runs simulated plants and devices on your computer and connects them to Fuuz: a plant
engine over OPC UA, and the simulators of the Factory Simulation Suite. This repository holds all of it.

| You want to | Read |
|---|---|
| use the app: download, dashboard, scenarios, AI assistant, cloud access | [binary/README.md](binary/README.md) |
| know the simulators, or work on them | [sims/README.md](sims/README.md) |
| build and publish a release | [sims/install/README.md](sims/install/README.md) |
| write a plant type | [Author a plant type](#author-a-plant-type), [cli/README.md](cli/README.md) |

Licensed under the [Apache License 2.0](LICENSE); the Fuuz and Kōjō names and logos are not part of it ([NOTICE](NOTICE)).

The rest of this page is about the plant engine and the edge stack around it.

## The plant engine
Pick a plant type and the engine runs that factory over OPC UA. The shipped plants use the Equipment codes of the
isa95-pure-mes Fuuz app (snapshot in `hierarchy/`). In the edge stack a Fuuz gateway stores every sample in QuestDB,
pushes a few facts to the MES in real time through store-and-forward, and the rest every 5 minutes.

- **Plan:** [PLAN.md](PLAN.md). **Contracts:** [contracts/](contracts/). Read these before building anything.
- QuestDB read/write rules that tests proved: [contracts/questdb-notes.md](contracts/questdb-notes.md).
- Nothing here writes to a Fuuz tenant unless you run a tool that does. `tools/pull-hierarchy.mjs` is read-only;
  `ecoat/`'s `wire-tenant.cjs` is a dry run unless `--apply` and `ECOAT_ALLOW_TENANT_WRITES=1` are both given. Tenant
  settings go in `docker/.env` (gitignored).

## Run
The engine (`sim/`) runs on this computer. The fuuz-sim app for Windows, macOS and Linux has it built in
and starts it with the app; pick a plant in its console.

From source (Node 22 or later):
```bash
cd sim && npm ci
STATE_FILE=./plant.json DEFAULT_PLANT=steel-processing npm start   # OPC UA :4850 (/UA/PlantSim), control API :4851
```
It reads `OPCUA_PORT` (4850), `CONTROL_PORT` (4851), `STATE_FILE` (the saved plant choice; set it, the default is
`/data/plant.json`), `DEFAULT_PLANT`, `DEFAULT_SIZE` (S), `SEED`, `TIME_FACTOR` (1), `OPCUA_ALT_HOSTS` (extra host names
the OPC UA endpoint advertises, comma list), `QDB_HTTP` (QuestDB's HTTP address, e.g. `http://localhost:9000`, for
sim_truth and backfill) and `SIM_HOST_LABEL` / `SIM_HOST_DESCRIPTION` (the console's host banner).

Its machines keep time like real ones: cycles run long and short, and samples arrive unevenly. `POST /params
{"irregularity": 0}` gives exact time, 2 the most ([contracts/control-api.md](contracts/control-api.md)).

The edge stack around it runs in Docker and reaches the engine at `host.docker.internal`:
```bash
cd docker && cp .env.example .env
docker compose up -d                           # QuestDB :9000/:8812, console :8085, harness :4853
docker compose --profile local-collect up -d   # + local collector (OPC UA → QuestDB) while there is no gateway
```

## Author a plant type
`node cli/bin/plant-sim.mjs` lists archetypes, scaffolds a plant, validates and lints it, previews it at each
size, starts it on the running sim, and injects failure modes and sensor faults. Every command has `--json`.
See [cli/README.md](cli/README.md). Agents follow `.claude/skills/plant-sim-authoring/SKILL.md`, or
connect over MCP (`node cli/bin/plant-sim.mjs mcp`; in the single executable, `fuuz-sim mcp-config`
prints the setup, see [binary/README.md](binary/README.md)).

```bash
node cli/bin/plant-sim.mjs new plant my-plant --name "My plant"
node cli/bin/plant-sim.mjs lint --profile my-plant
node cli/bin/plant-sim.mjs start my-plant --size S --time-factor 60
```
The CLI refuses to overwrite or delete a plant or archetype that git tracks, unless you pass `--shipped`.

## Build rules (every agent, every wave)
1. **Contracts are law.** Build against `contracts/*`. If a contract is wrong or missing something,
   **stop and report it** with a concrete proposed change. Do not quietly diverge. Changing a
   contract changes every other agent's work.
2. **Own your directories only.** Your brief lists them. Read anything; write only there.
3. **Paths, codes and tag lists come from `contracts/lib/resolve.mjs`.** Never re-derive an OPC UA
   path or an equipment code. Expressions are compiled with `contracts/lib/expr.mjs`, never `eval`.
4. **`node contracts/validate.mjs` must pass** after any change to profiles, archetypes or bindings.
5. **No docker here.** Test natively with Node 22. For QuestDB use your own instance:
   `tools/qdb-local.sh start <yourName> <port>` (ports: A 9100, B 9200, C 9300, D 9400, E 9500,
   F 9600, G 9700, H 9800). pg = port+1. Stop it when you're done. Never use :9000. Docker files
   are written and reviewed, and run by the user on the host.
6. **No Fuuz writes, no git commits, no pushes.** The lead merges and commits after each wave.
7. Every component has its own `package.json` (ESM, Node 22) and an `npm test` that runs headless
   and exits non-zero on failure.
8. Report honestly: what was verified and how, what was not, and what is stubbed. A "done" that
   was not run is worse than a "not done".

**Gateway sizing (2026-10-07).** The Fuuz gateway opens **one OPC UA session per subscribed data point**, so the sim's
`OPCUA_LIMITS` (sim/src/util.mjs) must stay above the largest plant: 240 on mesIsa95 today, 346+ at steel L,
808 at plastics L. `sim/test/unit.opcuaLimits.test.mjs` fails otherwise. At 50 sessions only CTL01 ever delivered
(contracts/namespace.md § Subscriptions).

## Layout
| Dir | What | Owner |
|---|---|---|
| `contracts/` | schemas, expression language, resolver, validator, DDL, the written contracts | lead |
| `hierarchy/` | read-only app hierarchy snapshot plus per-plant-type bindings | lead / D / E |
| `sim/` | engine, OPC UA, control API, PLC mailboxes, backfill | A |
| `collector/`, `sims/gateway/console/` (was `netctl/`) | local OPC UA → QuestDB collector; WAN cut sidecar (now the sims gateway console) | B |
| `ui/` | console | C |
| `profiles/` | archetypes and plant types | D (non-steel), E (steel) |
| `analytics/` | rollups, algorithms, harness, scoring | F |
| `edge/`, `tools/reconcile.mjs` | edge/cloud flow JSON, Fuuz model drafts, deploy runbook | G |
| `test/` | integration | H |
| `cli/` | `plant-sim` CLI: author and check plant types, drive the running sim (`--json` for agents); `plant-sim mcp` serves it as MCP tools | lead |
