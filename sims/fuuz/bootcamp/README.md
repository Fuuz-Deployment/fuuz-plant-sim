# Bootcamp 301: integration courses on the plant simulators

Nine hands-on courses that teach Fuuz integration on the fuuz-plant-sim simulators. Learners get a landing page with
their progress and a prerequisite panel, and a course viewer. The viewer walks each step with a screenshot, the exact
names to use, a link to the right page and a **Check my work** button.

Target tenant: `bootcamp301Sandbox` on `https://build.mfgx.fuuz.app` (enterprise mfgx). Everything here is built and
tested offline; nothing has been installed on a tenant yet (see [To confirm on the tenant](#to-confirm-on-the-tenant)).

| # | Course | Simulators | The learner builds |
|---|---|---|---|
| 1 | Print a label | zpl-printer, opcua-food-plant | TCP Printer device `labelsZebraLine1`, printer on the milk case design, the filler signal flow switched on |
| 2 | Calculate OEE | opcua-mes | System flow `bootcampOeeCalculator`, schedule `bootcampOeeEveryMinute` |
| 3 | ERP push and pull | sap-s4hana | System flows `bootcampErpPullOrders`, `bootcampErpPushConfirmation` |
| 4 | On-premise historian | historian, opcua-food-plant | System flow `bootcampHistorianTrend`, Integration flow `bootcampHistorianWriteback` (tag `SILO01.LevelFromFuuz`) |
| 5 | Two-way controller | enip-logix | System flows `bootcampPlcRead`, `bootcampPlcWriteSetpoint`, `bootcampPlcResetAlarms` |
| 6 | Data mapping | mqtt-factory | Data mapping `bootcampPostingToProductionRecord` + test case `asmZeroOneSample`, Integration flow `bootcampPostingMapper` |
| 7 | Keyless web APIs | opcua-mes (+ internet) | Connection `bootcampOpenMeteo`, flow `bootcampWeatherFetch`; HTTP Client device `bootcampMesRestApi`, flow `bootcampMesStatusFetch` |
| 8 | Event-driven notifications | enip-cheese | Channel `bootcampCheeseAlarms`, a recipient, Integration flow `bootcampAlarmNotifier` |
| 9 | Cut the cord | opcua-mes, netctl | Store-and-forward subscription `bootcamp.simsMesOpcua.MesTimeBuffered`, Integration flow `bootcampCordRecorder` |

`config.json` `learner[]` is the single list of every record a learner creates by hand. The tests hold each step's
**Name it exactly** table to it, in both directions.

## Files

| Path | |
|---|---|
| `config.json` | Tenant, module, gateways, the simulator packages and their markers, probes, the learner's names, package id and version |
| `paths/<nn>-<course>/<nn>-<step>.md` | The courses. YAML front matter (title, minutes, page, deepLink, routeConfirmed, screenshot, shot, check, actions) and Markdown. `00-overview.md` also carries the course fields |
| `src/checks.mjs` | Every check by id (94): JSONata over the tenant's facts, device probes and the learner's evidence |
| `src/flows.mjs` | The flows `bootcampCheck`, `bootcampRecord`, `bootcampSeed`, `bootcampApi` |
| `src/models.mjs` | `BootcampCourse`, `BootcampStep`, `BootcampProgress`, `BootcampEvidence` |
| `src/pages.mjs` | Every page a step links to, with `confirmed` |
| `src/screen/*` | The React sandbox screen (landing and course viewer share it; `config.ts` is generated per screen) |
| `lib/content.mjs`, `lib/markdown.mjs` | Reads `paths/`, renders the Markdown to HTML at build time, writes `shots/MANIFEST.md` |
| `build.mjs` | `node build.mjs` writes `dist/fuuz-bootcamp.json` and `shots/MANIFEST.md` (deterministic) |
| `package.mjs` | `node package.mjs` writes `dist/package-definition.json`; `--emit <dir>` adds GraphQL for the API Explorer |
| `shots/` | Screenshots (PNG) and `MANIFEST.md`, the list of the 38 to capture |
| `test/` | `npm test` (node:test; jsonata, yaml and esbuild resolve from `sims/node_modules`) |

## How it works

- **Content** lives in `paths/`. The build renders it and puts it into `bootcampSeed`. The landing page calls
  `bootcampApi home`. When the courses are missing, or `contentVersion` (a hash of `paths/`) differs, it runs `seed`
  first. Editing a step therefore means: edit the Markdown, rebuild, redeploy `bootcampSeed` and `bootcampApi`.
- **Checks** run in `bootcampCheck` and work in three stages:
  1. One GraphQL query reads the facts: gateways, devices and their gateway links, subscriptions, flows and
     schedules, installed packages, drivers, channels, connections, mappings, label designs and renders, and evidence.
  2. Device functions run through the gateway (`probes` in `config.json`), only for devices that exist.
  3. Each check's JSONata runs with `$eval` over `{ f, p, now, cfg }`.

  Check kinds:
  - `attest`: things the platform cannot see, such as a page on the learner's PC or netctl. The learner marks them
    done.
  - `all`: groups other checks. The prerequisites and **Check my work** steps use it.
- **Evidence**: every flow a learner builds ends with **Execute Flow** `bootcampRecord`
  `{ course, kind, ok, data, sourceTime }`. The checks read those rows, so they judge what the flow did, not only
  that it exists.
- **Progress**: one `BootcampProgress` row per learner and step, id `<userId>__<course>__<step>`.

## Install (target tenant)

1. **Gateway** `plant-sim-gateway` paired with the tenant (sims/install).
2. **Simulator packages** (`sims/fuuz/packages.json`):
   - OPC UA Food Plant
   - OPC UA MES
   - ControlLogix EtherNet-IP
   - Cheese Plant
   - MQTT Factory
3. **Plant Sim Labels** (`sims/fuuz/labels`), **Plant Sim Historian** (`sims/apps/historian/fuuz`) and **Plant Sim
   SAP S/4HANA** (`sims/apps/sap-s4hana/fuuz`).
4. **Bootcamp 301** (this package).
5. Give each learner the role **Bootcamp 301 Learner**: open the Roles page, add the user, refresh, then pick the
   role from the role menu. Building the integrations also needs a role that may create devices, flows, channels,
   connections and mappings (a developer role).
6. Open **Bootcamp 301** from the menu. The first visit loads the course content.

To build the package in a source tenant:

1. Create the module, the models, the routes and the access records with `package.mjs --emit` (`records.graphql`).
2. Create the four flows and two screens from `dist/fuuz-bootcamp.json` and deploy them.
3. Create the Package Builder definition (`package.graphql`), lint it and export the `.fuuz` file.

## Routes

| Page | Path | Confirmed |
|---|---|---|
| Bootcamp 301 (landing) | `/bootcamp301/bootcampLanding` | yes (this package's route) |
| Bootcamp 301 Course | `/bootcamp301/bootcampCourseViewer` | yes (this package's route) |
| Label Designs | `/simsLabels/plantSimLabelDesigns` | yes (Plant Sim Labels' route) |
| Device Gateways, Devices, Device Subscriptions, Event Explorer | `/system/internetOfThings/...` | **no**, guessed from the platform's `/system/<module>/<pluralModel>` pattern |
| Data Flows, Data Flow Schedules, Data Mappings | `/system/orchestration/...` | **no** |
| Connections | `/system/integration/connections` | **no** |
| Notification Channels, Recipients | `/system/notifications/...` | **no** |
| Installed Packages, Roles | `/system/configuration/installedPackages`, `/system/accessControl/roles` | **no** |

Unconfirmed links still open; the viewer shows "(path not yet confirmed)" under the button. To fix one:

1. Correct the path in `src/pages.mjs` and set `confirmed: true`.
2. Update `deepLink` and `routeConfirmed` in the steps that use it. The tests list each one.
3. Rebuild.

## To confirm on the tenant

- **Routes**: the twelve platform paths above.
- **Model field type** `JSON` (`src/models.mjs`). Also confirm that a package install creates and deploys models from
  DataModel and DataModelVersion selections.
- **The user id a Screen flow sees**: `USER_EXPR` in `src/flows.mjs` tries `$state.metadata`, then
  `$state.request`, then the `userId` the screen sends. Without any of them, progress is shared as `anonymous`.
- **Policy actions** `graphql:create` / `graphql:update`, and whether `$executeDeviceFunction` from a learner's
  session needs another permission. The probes run inside `bootcampCheck`.
- **GraphQL filters**:
  - `_neq` on `bootcampEvidence.kind`
  - `_startsWith` on `documentDesign` and `documentRender`
  - the `recipients`, `testCases` and `schedules` edges in `FACTS_QUERY`
- **Answer shapes**:
  - `opcuaRead`: a list or an object. The OEE expression accepts both.
  - Execute Flow output: the `data` wrapper. The steps accept both.
  - Data Mapping node output (course 6, step 6 troubleshooting).
- **Designer names**: the Send Notification, Data Mapping and Set Context nodes, the schedule's frequency field,
  and the channel's e-mail switch.
- **TCP Printer driver** on `plant-sim-gateway`. It is not on the current gateway; course 1, step 3 has the learner
  add it.
- **Screenshots**: none are captured yet. `shots/MANIFEST.md` lists all 38. The build embeds each PNG in its step
  (data URI, 6 MB in total at most).

## Tests

```
npm test            (from sims/fuuz/bootcamp; or node --test "test/*.test.mjs")
node build.mjs && node package.mjs
```

| File | What it checks |
|---|---|
| `test/content.test.mjs` | The courses and their structure. Front matter, checks, pages and deep links. Name it exactly matches `config.json` in both directions, and the packages (labels printer, `packages.json` devices and subscriptions, historian and S/4 flow ids). No digit before a lowercase letter in learner names. |
| `test/checks.test.mjs` | Every check compiles and answers on empty facts. Pass and fail fixtures for each course. `FACTS_TRANSFORM` on a GraphQL-shaped answer. |
| `test/flows.test.mjs` | The four flows run node by node against an in-memory tenant (`test/engine.mjs`). Covers seed twice; home, course, check, attest, prereqs, mark and evidence; probes and probe failure. Also the JavaScript node rules and the flow ids. |
| `test/snippets.test.mjs` | The JSONata each step tells the learner to paste. It runs against answers shaped like the simulators and the packages' flows, and the result goes into that course's checks. |
| `test/build.test.mjs` | Covers several build outputs:<ul><li>deterministic output</li><li>the screens: deep MUI imports, no GraphQL, TSX that parses</li><li>role, menu and policy</li><li>models and Package Builder selections</li><li>screenshot manifest</li></ul> |
