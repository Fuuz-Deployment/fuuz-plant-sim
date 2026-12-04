# Bootcamp 301: integration courses on the plant simulators

Eleven hands-on courses that teach Fuuz integration on the fuuz-plant-sim simulators, plus an extra-credit EDI course
(12). In courses 1 to 9 and 12 learners build by hand. In courses 10 and 11 Claude builds over MCP and the learner
writes the prompts, reviews and verifies. Learners get a landing page with
their progress, a Prerequisites tab beside the Courses tab, and a course viewer. The viewer walks each step with a screenshot, the exact
names to use, a link to the right page and a **Check my work** button. A Slides screen shows the theory deck
(`deck/`) one slide at a time with its narration, for a live class (Follow trainer) or on your own.

Target tenant: `bootcamp301Sandbox` on `https://build.mfgx.fuuz.app` (enterprise mfgx). Installed there on 2026-12-03
(see [Installed in bootcamp301Sandbox](#installed-in-bootcamp301sandbox-2026-12-03)). The landing page shows the
courses with live prerequisite status, and Check my work runs.

The three screens are standard canvas screens. Each shows one HTML page (`src/page/*`) in a frame, and the page talks to
`bootcampApi` through a hidden bridge on the screen: a Text input, a Flow Button and its inline flow, and a reply
field (`../lib/canvas-page.mjs`). This is the HTML-element pattern of the device dashboards (`../dashboards`), and the
pages use the same shared-ui kit (`kit.css`, `kit.js`). build.mfgx does not run React sandbox screens, which the
first version used.

| # | Course | Simulators | The learner builds |
|---|---|---|---|
| 1 | Print a label | zpl-printer, opcua-food-plant | TCP Printer device `Labels: Zebra line printer 1 (raw TCP 9100)`, printer on the milk case design, the filler signal flow switched on |
| 2 | Calculate OEE | opcua-mes | System flow `bootcampOeeCalculator`, schedule `bootcampOeeEveryMinute` |
| 3 | ERP push and pull | sap-s4hana | System flows `bootcampErpPullOrders`, `bootcampErpPushConfirmation` |
| 4 | On-premise historian | historian, opcua-food-plant | System flow `bootcampHistorianTrend`, Integration flow `bootcampHistorianWriteback` (tag `SILO01.LevelFromFuuz`) |
| 5 | Two-way controller | enip-logix | System flows `bootcampPlcRead`, `bootcampPlcWriteSetpoint`, `bootcampPlcResetAlarms` |
| 6 | Data mapping | mqtt-factory | Data mapping `bootcampPostingToProductionRecord` + test case `asmZeroOneSample`, Integration flow `bootcampPostingMapper` |
| 7 | Keyless web APIs | opcua-mes (+ internet) | Connection `bootcampOpenMeteo`, flow `bootcampWeatherFetch`; HTTP Client device `Bootcamp: MES simulator REST API (HTTP Client)`, flow `bootcampMesStatusFetch` |
| 8 | Event-driven notifications | enip-cheese | Channel `bootcampCheeseAlarms`, a recipient, Integration flow `bootcampAlarmNotifier` |
| 9 | Cut the cord | opcua-mes, netctl | Store-and-forward subscription `bootcamp.simsMesOpcua.MesTimeBuffered`, Integration flow `bootcampCordRecorder` |
| 10 | Connect Claude to your tenant | none | Fuuz for VS Code with an API key, Claude Code registered through the local auth proxy, prompts on their own `BootcampProgress` (progress, minutes per course), saved script `bootcampCourseTimes` (by Claude) |
| 11 | Enterprise meets plant floor | sap-s4hana, opcua-food-plant | By Claude over MCP: models `BootcampOrderTracker`, `BootcampProductionCount`; System flows `bootcampFloorOrderPull`, `bootcampFloorOrderStart`; Integration flows `bootcampFloorCount` (filler counter) and `bootcampFloorAutoConfirm` (data change, posts to SAP) |
| 12 | Extra credit: EDI mapping | none (the file is the flow payload) | Data mappings `bootcampEdiX12850ToOrder`, `bootcampEdiOrdersToOrder`, `bootcampEdiOrderToAck` with test cases; System flows `bootcampEdiAck`, `bootcampEdiX12Inbound`, `bootcampEdiEdifactInbound` |

Courses 10 and 11 need what Fuuz cannot see on the learner's PC (VS Code, the extension, Claude), so course 10 is
mostly attest checks; its last step leaves the saved script, which a check reads. Course 11's checks read the models,
the flows and the evidence the flows record. Each learner needs an API user with a policy in this tenant (Full Access
in the sandbox) and its key, issued by an enterprise administrator. Over an API key Claude acts as the API user, so the
progress prompts name the learner by email.

`config.json` `learner[]` is the single list of every record a learner creates by hand. The tests hold each step's
**Name it exactly** table to it, in both directions.

## Files

| Path | |
|---|---|
| `config.json` | Tenant, module, gateways, the simulator packages and their markers, probes, the learner's names, package id and version |
| `paths/<nn>-<course>/<nn>-<step>.md` | The courses. YAML front matter (title, minutes, page, deepLink, routeConfirmed, screenshot, shot, check, actions) and Markdown. `00-overview.md` also carries the course fields |
| `src/checks.mjs` | Every check by id (105): JSONata over the tenant's facts, device probes and the learner's evidence |
| `src/flows.mjs` | The flows `bootcampCheck`, `bootcampRecord`, `bootcampSeed`, `bootcampSlideSeed`, `bootcampApi` |
| `src/models.mjs` | `BootcampCourse`, `BootcampStep`, `BootcampProgress`, `BootcampEvidence`, the EDI course's `BootcampEdiOrder`, `BootcampEdiOrderLine` (upsert on), and the Slides screen's `BootcampSlide`, `BootcampSlideSession` |
| `solutions/mapping/` | Course 6's reference Data Mapping as the Data Mapper built it (`mapping`, laid-out `diagram`, `testCase`). The tests hold steps 3 and 4 to it and run it on the decoded messages |
| `solutions/edi/` | The EDI course's sample files (made up for the course), what the EDI Translation node read from each (`*.read.json`), and its reference Data Mappings as the Data Mapper built them (`mapping`, laid-out `diagram`, `testCase` { name, payload, result }). The tests hold the steps to them |
| `src/pages.mjs` | Every page a step links to, with `confirmed` |
| `src/page/page.js`, `page.css` | The page of the landing and course viewer screens; the build adds a config that says which view a screen opens on |
| `src/page/slides.js`, `slides.css` | The Slides screen's page (on top of `page.css`) |
| `slides/` | The deck for the Slides screen: `slides.json` (title, section, narration, trainer cues per slide) and one 1280x720 WebP per slide. Generated by `npm run app-slides` in `deck/`; the deck test fails when it falls behind the deck |
| `../lib/canvas-page.mjs` | The canvas screen around the page: the frame, the hidden bridge (input, Flow Button, reply) and its inline flow to `bootcampApi`. Label Designs uses it too |
| `lib/content.mjs`, `lib/markdown.mjs` | Reads `paths/`, renders the Markdown to HTML at build time, writes `shots/MANIFEST.md` |
| `build.mjs` | `node build.mjs` writes `dist/fuuz-bootcamp.json` and `shots/MANIFEST.md` (deterministic) |
| `package.mjs` | `node package.mjs` writes `dist/package-definition.json`; `--emit <dir>` adds GraphQL for the API Explorer |
| `shots/` | Screenshots (PNG) and `MANIFEST.md`, the list of the 43 to capture |
| `test/` | `npm test` (node:test; jsonata and yaml resolve from `sims/node_modules`) |
| `deck/` | The slide deck (trainer and student editions, study guide, and the Slides screen's `slides/`): the theory behind the courses, as YAML slides and SVG diagrams built into a .pptx in the LMS cover style. See [deck/README.md](deck/README.md) |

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
- **Slides** (`/bootcamp301/bootcampSlides`): `bootcampApi slides` returns the deck without images; the first visit
  after an install runs `slideSeed` (`bootcampSlideSeed` writes the 79 `BootcampSlide` rows, images as data URIs).
  Each image is loaded with `slide {number}` as the learner reaches it, and the next one is fetched ahead.
  - **On your own**: Previous / Next, the arrow keys, a section picker, Notes (the narration, N), Full screen (F).
    The screen remembers your slide; `?slide=N` opens a given one.
  - **Present**: the trainer presses Present. One `BootcampSlideSession` row (id `live`) holds who presents and the
    slide. The trainer's notes also show the live-class cues. Someone else may take over once the presenter has been
    idle for `slideSession.takeOverMinutes` (15), or at once with Take over.
  - **Follow trainer**: learners who open the screen while someone presents follow their slide (the session is read
    every `slideSession.followSeconds`, 3). Paging away turns following off and offers Back to the trainer.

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
2. Create the five flows and three screens from `dist/fuuz-bootcamp.json` and deploy them.
3. Create the Package Builder definition (`package.graphql`), lint it and export the `.fuuz` file.

## Routes

Every path was opened on bootcamp301Sandbox (platform 2026.12.0, 2026-12-03) and showed its page; `src/pages.mjs` has
`confirmed: true` for all of them. Several platform pages are not where the `/system/<module>/<pluralModel>` pattern
puts them.

| Page | Path |
|---|---|
| Bootcamp 301 (landing), Course, Slides | `/bootcamp301/bootcampLanding`, `/bootcamp301/bootcampCourseViewer`, `/bootcamp301/bootcampSlides` (this package's routes) |
| Label Designs | `/simsLabels/plantSimLabelDesigns` (Plant Sim Labels' route) |
| Device Gateways, Devices | `/system/internetOfThings/deviceGateways`, `/system/internetOfThings/devices` |
| Device Subscriptions | no list page: the Subscriptions tab of a device. Course 9 links `/system/internetOfThings/devices/simsMesOpcua?component=DeviceSubscriptionNestedTable` |
| Event Explorer | `/system/orchestration/eventExplorer` |
| Data Flows, Data Mappings | `/system/orchestration/dataFlows`, `/system/orchestration/dataMappings` (a flow's designer is `/system/orchestration/flowDesigner/<versionId>`) |
| Data Flow Schedules | `/system/orchestration/dataFlowSchedulesEditor` |
| Connections | `/system/integration/connections` |
| Notification Channels, Recipients | `/system/internetOfThings/notificationChannels`, `/system/internetOfThings/Recipient` |
| Installed Packages, Roles | `/system/configuration/installedPackages`, `/system/configuration/roles` |

To change a link: correct the path in `src/pages.mjs`, update `deepLink` and `routeConfirmed` in the steps that use it
(the tests list each one), and rebuild.

## Installed in bootcamp301Sandbox (2026-12-03)

The tenant's gateway was paired as `bootcamp-gw` (a second gateway container, compose project `bootcamp-gw`, on the
plant-floor network), not `plant-sim-gateway`. Everything was built for it with `SIMS_GATEWAY=bootcamp-gw` (see
[../README.md](../README.md#another-gateway-id)).

| Step | How | Result |
|---|---|---|
| Food Plant, MES, MQTT Factory 1.3.1, Cheese 1.1.1, ControlLogix 1.3.0 | `.fuuz` copies from `retarget-gateway.mjs` (MES, MQTT, Cheese and Logix also with `--drop-models` for the access records), Manual Installation | completed. MES and Logix needed the subscription workaround (see ../README.md) |
| Plant Sim Labels | `setup.graphql` (13 custom fields, `Zpl`), then `tenant-emit.mjs` in the API Explorer | 9 flows and the screen deployed |
| Plant Sim Historian, Plant Sim SAP S/4HANA | `tenant-emit.mjs` in the API Explorer | 6 and 24 flows deployed |
| Bootcamp 301 | `tenant-emit.mjs` in the API Explorer; the four models with the MCP data model tool, then deployed | 4 flows, 2 screens, routes, role `bootcampLearner`, 4 models deployed |
| Bootcamp 301, twelve courses | New versions of the four flows (1.2.0; `bootcampCheck` 1.2.1) and the two screens (1.0.9), created and deployed in one API Explorer mutation with `forceStopPreviousVersions`; the six models were already current | The landing page reseeded 12 courses (127 steps) with the 32 screenshots; every course's prerequisites Ready or Confirm; Check my work passed on course 11 step 7 and answered Not yet on course 10 step 8 |
| Bootcamp 301, 2026-12-04 | `bootcampCheck` 1.1.0, `bootcampSeed` and `bootcampApi` 1.3.0, screens 1.0.12 (Prerequisites tab), deployed in the API Explorer | Devices found by name; course 1 run end to end, every check passes (print by hand and the filler signal print on the ZPL simulator) |
| Bootcamp 301 0.3.0, Slides screen (2026-12-04) | Models `BootcampSlide`, `BootcampSlideSession` with the MCP data model tool, deployed; then one API Explorer mutation (4.2 MB of variables) creating `bootcampSlideSeed` 1.0.0, `bootcampApi` 1.4.0, screen `bootcampSlides` 1.0.0, its route, the role's menu and the policy, all deployed | The first visit seeded 79 slides; paging loads each image; Present writes the `live` session row and moves it with the slide; Stop presenting ends it. Follow trainer needs a second signed-in user and was checked only against a mock |

Every device reports OK through `bootcamp-gw` (OPC UA "connected", Logix and Cheese status 12384, MQTT "Connected to
broker.", HTTP "working").

Answers from the tenant:

- **Sandbox screens are not supported on build.mfgx**: the first (React) versions of both Bootcamp screens and Label
  Designs answered "The component type sandbox is not supported." They are canvas screens now (see the top of this
  file), and all three open and work there.
- **The screen bridge**: a Flow Button's payload can read `$metadata.user.id`, so every call carries the signed-in
  user's id and progress is per learner. An Execute Flow node's output is the called flow's answer itself (no `data`
  wrapper). A Text input renders `data-data-path` and `name` set to its data path.
- **ids filter as `String`**: `where: { id: { _in: $x } }` takes `[String!]`, not `[ID!]` (the first install of
  `bootcampSeed` failed on it), and there is no `_neq` (use `_not: { field: { _eq: ... } }`). Every query in
  `src/flows.mjs` and `src/checks.mjs` now validates against the tenant's schema.
- **Data models**: `JSON` is a valid field type. `idField: 'id'` is refused ("must be a required, unique string field";
  `id` is `ID!`), so the models no longer set it: the flows write the ids themselves. `DataModelCreateInput` takes no
  `moduleId`, data model type or nested `versions`, so models are created with the MCP tool, not GraphQL.
- **GraphQL filters**: `_startsWith` and `_in` work in queries.
- **Shared access records**: a package that updates the Plant Simulators policy fails with "Cannot query field \"newDate\"
  on type \"AccessControlPolicy_CustomFieldsNode\"" (a custom field in the schema with no DataModelCustomField record). A
  platform issue to report; installing the later packages without their access records avoids it.
- **TCP Printer driver**: `tcpPrinter` is in the tenant's driver list.

## To confirm on the tenant

Confirmed by running the screens as an administrator: the user id (from the screen), the live probes inside
`bootcampCheck`, and the `FACTS_QUERY` edges. Not checked yet:

- **Policy actions** `graphql:create` / `graphql:update`, and whether `$executeDeviceFunction` from a learner's
  session needs another permission: run the screens as a user who has only the Bootcamp 301 Learner role.
- **Answer shapes**: `opcuaRead` (a list or an object; the OEE expression accepts both), the Execute Flow `data`
  wrapper (the steps accept both), the Data Mapping node output.
- **Designer names**: the Send Notification, Data Mapping and Set Context nodes, the schedule's frequency field,
  and the channel's e-mail switch.
- **Course 9 (netctl)** cuts the network of `plant-sim-gateway`'s container. On a tenant with another gateway, netctl
  must target that gateway's container.
- **Screenshots**: none are captured yet. `shots/MANIFEST.md` lists all 43. The build embeds each PNG in its step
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
| `test/snippets.test.mjs` | The JSONata each step tells the learner to paste. It runs against answers shaped like the simulators and the packages' flows, and the result goes into that course's checks. For EDI: the EDI Translation node's read of each sample file (captured in `solutions/edi/*.read.json`) gives, through The order, the reference mappings' test input; every field the mappings read is there; and Order and lines, the upsert variables, the ack document and the acknowledgement text the node wrote feed the order checks. |
| `test/build.test.mjs` | Covers several build outputs:<ul><li>deterministic output</li><li>the screens: canvas design, the bridge and its inline flow, no GraphQL, page scripts that parse</li><li>role, menu and policy</li><li>models and Package Builder selections</li><li>screenshot manifest</li></ul> |
