# plant-sim

> **Split out of `csFuuz/fuuz`** (2026-11-22), with history. This repo is a companion to the MES ISA 95 app and does not contain its code.
>
> **Sibling dependencies (clone next to this repo, never copy in):**
> - `csFuuz/fuuz-isa95-mes`: the **isa95-pure-mes** app. The simulator uses its Equipment codes (snapshot in `hierarchy/`), and `ecoat/` builds from its Process Configuration planner (`PROCESS_CONFIG_SRC`, see `ecoat/README.md`).
> - The **mesIsa95** Fuuz tenant (self-hosted). Connection settings go in `docker/.env` (gitignored): `FUUZ_API_URL`, `FUUZ_TENANT`, `FUUZ_API_KEY`. The URLs in the docs are placeholders (`<fuuz-host>`, `<tailnet>`, `<pc-name>`).
> - Docker (Desktop on Windows) for the edge stack in `docker/` (QuestDB, console, harness, collector) and the Fuuz gateway; the engine itself runs on the host. Nothing here writes to the tenant unless you explicitly run the tools that do.
> - `ecoat/` is the e-coat line OPC UA simulator, moved here from `isa95-pure-mes/screens/processConfiguration/plantsim`. Its `wire-tenant.cjs` is a dry run unless `--apply` and `ECOAT_ALLOW_TENANT_WRITES=1` are both given.

A local plant simulator for the **isa95-pure-mes** app on **mesIsa95**. Pick a plant type and it
runs that factory over OPC UA, using the app's own Equipment codes. A Fuuz gateway (Phase F) stores
every sample in QuestDB at the edge. It pushes a few facts to the MES in real time through
store-and-forward, and the rest every 5 minutes.

- **Plan:** [PLAN.md](PLAN.md). **Contracts:** [contracts/](contracts/). Read these before building anything.
- **Status:** waves 0 and 1 done (contracts v1.1, engine, collector, netctl, console shell, five
  non-steel plant types). Wave 2 (steel processing, analytics, console tabs) is next.
- QuestDB read/write rules that tests proved: [contracts/questdb-notes.md](contracts/questdb-notes.md).
- **Nothing goes to Fuuz until the local build is signed off.** `tools/pull-hierarchy.mjs` is
  read-only.

## Run
The engine (`sim/`) runs on this computer, not in Docker. Users get it in the fuuz-sim app: the fuuz-sim installer
(Factory Simulation Suite) for Windows, macOS and Linux runs it; pick it in the setup wizard and turn it on in the
dashboard. The installer is not released yet.

From source (Node 22 or later):
```bash
cd sim && npm ci
STATE_FILE=./plant.json DEFAULT_PLANT=steel-processing npm start   # OPC UA :4850 (/UA/PlantSim), control API :4851
```
It reads `OPCUA_PORT` (4850), `CONTROL_PORT` (4851), `STATE_FILE` (the saved plant choice; set it, the default is
`/data/plant.json`), `DEFAULT_PLANT`, `DEFAULT_SIZE` (S), `SEED`, `TIME_FACTOR` (1), `OPCUA_ALT_HOSTS` (extra host names
the OPC UA endpoint advertises, comma list), `QDB_HTTP` (QuestDB's HTTP address, e.g. `http://localhost:9000`, for
sim_truth and backfill) and `SIM_HOST_LABEL` / `SIM_HOST_DESCRIPTION` (the console's host banner).

The edge stack around it stays in Docker and reaches the engine at `host.docker.internal`:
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
`OPCUA_LIMITS` (sim/src/opcua.mjs) must stay above the largest plant: 240 on mesIsa95 today, 346+ at steel L,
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
