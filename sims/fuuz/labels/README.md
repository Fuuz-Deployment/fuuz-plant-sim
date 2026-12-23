# Plant Sim Labels

This Fuuz app supports the training scenario **"Set up an integration to print a label"**. Its parts:

- ZPL label designs stored on the platform's document design models, with custom fields.
- A screen to manage the designs, with a live label preview.
- Event-driven flows that print a label when a simulator posts production.

The design storage is the same one the MES ISA-95 Label Designer uses: engine `zpl-handlebars` and the id prefix `zplLabel_`. As a result, each screen lists the other's designs.

```
node build.mjs                    dist/fuuz-labels.json        every record (flows, screen, route, custom fields, seeds, subscriptions)
node package.mjs                  dist/package-definition.json the Package Builder definition (module group, module, flows, screen, route)
node package.mjs --emit <dir>     + package / setup / subscriptions .graphql and .variables.json for the API Explorer
npm test                          node --test (Node 22; jsonata from sims/node_modules)
node tools/mappings.mjs specs|import <file>   the label Data Mappings: specs for the Data Mapper builder, import what it built
```

## Data model

A label design is a `DocumentDesign` (`id zplLabel_…`, `name`, `description`, `active`) with versions in `DocumentDesignVersion`.

- Each save creates the next version: `1.0.0`, `1.0.1`, and so on. The version `description` holds the version notes.
- Each save is deployed at once through `deployDocumentDesignVersion`.
- The flows read the design from `effectiveDeployment.design`.

The version's `design` JSON is the source of truth:

```
{ engine: "zpl-handlebars", formatVersion: 1,
  stock: { widthDots, heightDots, dpmm, dpi, displayUnit: "in" },        size and density
  template: "^XA … {{placeholder}} … ^XZ",                              the ZPL
  bindings: [{ name, path?, format?, sample, description }],           the placeholders (path: legacy JSONata, see below)
  mapping: { flowId, dataMappingId },                                  the native Data Mapping that fills them
  samplePayload: { message, read? },                                   sample data for "Test with sample"
  site, productFamily,
  trigger: { device, subscription?, topicFilter?, mode: change|everyN|always, keyPath?, countPath?, everyN?,
             decode?, read?, ack?, enabled },
  printerDeviceId, copies }
```

### Placeholder mapping: a native Data Mapping

Each design's placeholders are filled by a Fuuz **Data Mapping** (Orchestration, Data Mappings), built in the Data
Mapper, and run by a small mapping flow of its own:

```
labelMap<Design>:  Request -> Try -> [Prepare (transform)] -> Data Mapping labelMap_<Design> -> Response { values }
                                -> on error: Response { values: {}, error }
```

- The input is the label event (`value`, `payload`, `fields`, `topic`, `receivedAt`, `key` …); the output schema is the
  design's placeholders. The mapping uses the Data Mapper's own nodes: constants, lookup tables with lookups (SKU to
  product, VIN codes to model, trim and year), date formats and add (best-by dates, Julian codes) and formulas.
- The Data Mapper has no string functions, so a mapping flow can start with a **Prepare** transform for string work
  (the SSCC body and text, the VIN positions, the GS1 posting fields). Only the Cheddar, VIN and assembly designs have one.
- `labelsPrint` calls the flow with `$executeFlow(mapping.flowId, event)`. Values given in the request win over the
  mapping's. A mapping error comes back as `mappingError` and the label is refused as missing values.
- A design without `mapping` (one saved before this, or made in the MES Label Designer) still uses the JSONata `path` of
  each binding.

The mappings live in `formats/mappings.mjs` (lookup tables, Prepare, one source per placeholder). To change one:

1. Edit `formats/mappings.mjs`, then `node tools/mappings.mjs specs <specs.json>`.
2. Open `/system/orchestration/dataMappingEditor` on a tenant, load `tools/data-mapper.browser.js` in the page and run
   `await buildLabelMappings(specs)`. It builds each diagram with the editor's own engine and runs the sample.
3. Save the result and `node tools/mappings.mjs import <built.json>`. It checks the editor's result against
   `lib/mapping.mjs`, lays the diagram out in columns and writes `mappings/<flowId>.json`, which the build installs
   (DataMapping, version 1.0.0, deployment, and a "Sample message" test case).

On a tenant, a learner can change a mapping in the Data Mapper directly: save a new version and deploy it; the mapping
flow always runs the deployed version.

### Custom fields

There are 13 `DocumentDesign` custom fields. Every save mirrors the design into them, so platform tables and filters can show them:

| Group | Fields |
|---|---|
| Document | `documentType` (`Zpl`), `documentEngine`, `pageWidth`, `pageHeight`, `pageSizeUnit` (`in`), `printDpi`, `pageOrientation` |
| Label | `labelSite`, `labelProductFamily`, `labelSourceDevice`, `labelSourceKey`, `labelTrigger`, `labelPrinterDeviceId` |

The Document fields use the same API names as the MES Label Designer's fields.

`labelsSeed` (the screen's **Load sample formats** button) creates the fields that are missing, and the `Zpl` render format. It matches by API name and never changes a field that exists. The package does not carry the field definitions, because the MES Label Designer uses seven of them too, and an install or uninstall here must not touch those.

Until the fields exist, saves still work: the custom-field write is wrapped in a try/catch and comes back as a warning. To create the fields without the button, run `setup.graphql` (`node package.mjs --emit <dir>`), without the ones the tenant already has.

### Label history

Every printed (or recorded) label is a `DocumentRender` with format `Zpl`:

- `payload`: `{ event, values, auto }`. `auto` is `{ versionId, n }` for a label from a signal: the n-th of that version, with `count` and `epoch` for a design that prints every N counts.
- `metadata`: `{ renderedContent: <the ZPL>, printed, printError, printerDeviceId, source: signal|manual, copies, stock }`.

The flows also use this history to decide whether a new message should print.

### One label per case

The gateway's messages run in parallel and can arrive seconds late and out of order. For a design that prints every N
counts, `labelsPrint` therefore records the label before it prints, under an id made of the design, the counter's epoch
and the block (`MilkCaseDetroit-e0-n12-57563`). Only one run can create that record, and only that run prints. It then
adds the result (`printed`, `printError`) to the record. If the record cannot be written, nothing prints.

A counter that falls more than 10 blocks was reset, which starts a new epoch. A smaller step back is a late message.

### Automatic stop

A design stops by itself after 500 labels from its production signal, so a flow that nobody watches does not print and
store labels for weeks. The **History** tab then says so. To print that many again, save the design (a save deploys a new
version, and the count is per version). A label printed by hand does not count.

- **Stop after (labels)** on the Mapping tab changes the limit. 0 means never.
- Designs that acknowledge a PLC posting (bourbon and cheddar pallets) have no limit, because the machine waits for the
  answer. Switch their signal flow off when you are done.
- The signal flow itself keeps running. Switch it off to stop that too.
- The count comes from the newest 100 history records of the designs that share the message. If two designs listen to
  the same subscription, one can start over when the other fills those 100.

## Screen: Plant Sim Label Designs (`/simsLabels/plantSimLabelDesigns`)

The screen is a standard canvas screen that shows one HTML page (`src/page/*`) in a frame. The build inlines two
generated copies in the page:

- `lib/core.js` as `LABEL_CORE`. This is the same merge and validation code the flows run.
- `lib/render.mjs` as `ZPL.renderZpl`.

All data goes through the `labelsDesignApi` flow, by way of a hidden bridge on the screen (a Text input, a Flow Button
and its inline flow, and a reply field; see `../lib/canvas-page.mjs`), the HTML-element pattern of the device
dashboards, styled with their shared-ui kit (`../dashboards/kit.css`, `kit.js`). The page has no GraphQL of its own,
and the label preview is drawn in the page (`lib/render.mjs`), with no call to a printer or the platform. The first
version was a React sandbox screen, which build.mfgx does not run.

What the screen does:

- **List.** Search designs, see each one's site, product family, size and source, and switch a design active or inactive. An inactive design is never printed by a signal.
- **Add, Clone, Save.**
  - Clone copies the current design into a new, unsaved one.
  - Save validates the design, then writes a new version, deploys it and writes the custom fields.
- **Design tab:** name, description, site, product family, width and height (in), dpi (152/203/300/600), copies, version notes, active, and the version list.
- **ZPL tab:** the template, plus chips for its placeholders. A chip shows orange when the placeholder has no mapping.
- **Mapping tab:**
  - The source device and subscription key, or an MQTT topic filter.
  - When to print: when a key changes, every N counts, or on every message.
  - The printer.
  - The placeholders: an optional format and a sample value each, filled by the design's Data Mapping. "Open in the Data Mapper" and "Open the mapping flow" go to it.
- **Sample data tab:** a raw gateway message (and an optional device-read answer) as JSON.
- **History tab:** the last 25 labels: when, which version, the source, whether it printed, and the values. "Show" previews a past label.
- **Preview pane:** the label drawn offline as SVG. "Sample values" redraws on every keystroke.
  - "Test with sample" runs the mapping on the server (`labelsPrint` as a dry run) over the sample message.
  - "Test with last event" does the same over the event of the last printed label.
  - "Print now" prints the saved design on the chosen printer and records it. It never acknowledges a PLC.
  - The merged ZPL is shown underneath.

### How the preview is drawn

`lib/render.mjs` is this app's own small ZPL interpreter. It handles these commands:

```
^XA ^XZ ^LH ^PW ^LL ^FO ^FT ^A ^CF ^FB ^FH ^FR ^GB ^BY ^BC ^B3 ^FD ^FS
```

It ignores printer settings (`^CI ^PQ ^PR ^MD …`) and warns about anything else, or when text runs off the label.

- **Barcodes are exact.** Code 128 includes subsets A/B/C, FNC1 and the GS1-128 `>;>8…` codes, with Zebra's mode-N behaviour. It was checked bar for bar against the Label Designer's vendored renderer.
- **Fonts are approximate.** Text uses a condensed sans-serif in place of the printer's font 0.

## Flows (module `simsLabels`)

| Flow | Type | What it does |
|---|---|---|
| `labelsOnSignal` | System | Input: `{ device, message }`.<br>1. Normalizes the gateway message: the routing key gives the subscription key; MQTT messages give the topic and JSON payload; Modbus messages give the words; tag messages give the value.<br>2. Loads the active `zplLabel_` designs and keeps those whose trigger takes this message (device, subscription, topic filter).<br>3. Compares each against its last label: `change` checks the key, `everyN` checks whether the counter crossed a multiple of N, `always` always prints.<br>4. Calls `labelsPrint` for each design that should print. |
| `labelsPrint` | System | One label. Input: `{ designId, event \| message (+ device, read), values?, printerDeviceId?, copies?, dryRun?, allowMissing?, ack?, source?, design? }`.<br>1. Runs the design's mapping flow (or, for a design without one, its JSONata bindings).<br>2. Merges the template. Values inside `^FD` are hex-escaped under `^FH`, so `^ ~ _` in data cannot break the label. Formats: `upper`, `digits:N`, `max:N`, `fixed:N`, `int`, `gs1` (adds the check digit).<br>3. Refuses to print when a value is missing, unless `allowMissing` is set.<br>4. Prints with `printerPrintRaw { filename: <id>-<millis>.zpl, data }`, if a printer is configured.<br>5. Records a `DocumentRender`.<br>6. Acknowledges the PLC handshake, if the trigger has one and printing did not fail. |
| `labelsDesignApi` | Screen | The screen's API: `list`, `get`, `lookups` (printers, subscriptions), `save`, `setActive`, `preview`, `print`, `seed`. |
| `labelsSeed` | System | Creates the 5 sample formats, the `Zpl` render format and the 13 custom fields when they are missing. Safe to run again. The screen's "Load sample formats" button calls it. |
| `labelMap<Design>` | System | One per sample design: the event through the design's Data Mapping (see above). Answers `{ values }` or `{ values: {}, error }`. |
| `labelsSignal<Simulator>` | Integration | A Device Subscription node, then `labelsOnSignal`. There is one per source and they **ship inactive** (see below). |

## Sample formats (all ZPL written for this app, `formats/*.zpl`)

| Design | Factory and product | Size | Source and trigger |
|---|---|---|---|
| `zplLabel_BourbonPalletBardstown` | ACME Distilling, Bardstown: bourbon cases | 4x6 in, 203 dpi | Distillery Modbus `POST` = input registers 550+21 (production posting block). Prints when the posting number `fields.seq` changes. Acknowledges with `modbusWriteCoils { address: 16, values: [true] }`. |
| `zplLabel_CheddarPalletSscc` | ACME Creamery, Green Bay: cheddar 40 lb blocks (GS1 SSCC pallet label) | 4x6 in, 203 dpi | Cheese ControlLogix `pkgpost_seq` = `PkgPost.Seq`. Prints when it changes. Reads the posting with `plcReadTags` (PkgPost members) and acknowledges with `plcWriteTag PkgPost.Ack BOOL true`. |
| `zplLabel_MilkCaseDetroit` | ACME Detroit Dairy: half-gallon milk cases | 4x3 in, 203 dpi | Food plant OPC UA `Filler_ProdProcessedCount` (already in the Food Plant package). Prints every 12 bottles, and stops after 500 labels. |
| `zplLabel_VinTagSpartanburg` | ACME Motors, Spartanburg: vehicle VIN tag | 4x2 in, 300 dpi | Auto plant MQTT `lastoff_vin`, topic `acme/spartanburg/assembly/ga-line/LastOff/VIN`. Prints when the VIN changes. |
| `zplLabel_Asm01CaseLabel` | ACME Detroit Assembly line 1: brake assembly cases | 4x3 in, 203 dpi | MQTT factory `postproduction`, topic `acme/detroit/assembly/line1/+/PostProduction`. Prints when the posting changes. |

The GS1 company prefix is `0614141`, the example prefix from the GS1 specifications. Do not print these labels on real goods.

## Exercise: wire a simulator to a label

The gateway `sims-gateway` and the simulator devices come from the simulator packages. The learner creates the following:

1. **Printer device** (Devices, then New). The flows only need the device id; `printerPrintRaw` sends the raw ZPL.

   | Setting | Value |
   |---|---|
   | Id | `labelsZebraLine1` |
   | Name | `Labels: Zebra line printer 1 (raw TCP 9100)` |
   | Driver | **TCP Printer** (`tcpPrinter`, driver type `printer`) |
   | Configuration | `{ "host": "<printer IP or hostname>", "port": 9100 }` |
   | Gateway | Link the device to `sims-gateway`, which must reach the printer on port 9100 |

   With no physical printer, any TCP listener on port 9100 will take the job. For example, a Zebra emulator, or `nc -l 9100 > label.zpl` on a host the gateway can reach.

2. **Device subscriptions** on `sims-gateway`. The id is `sims.<device>.<key>`; the key is what a design's trigger names. Alternatively, run `subscriptions.graphql` from `--emit`.

   | Id | Type | Configuration |
   |---|---|---|
   | `sims.simsDistilleryModbus.POST` | Modbus values | Input Register, address 550, length 21 |
   | `sims.simsCheeseLogix.pkgpost_seq` | Tag values | `PkgPost.Seq`, DINT |
   | `sims.simsAutoPlantMqtt.lastoff_vin` | MQTT topics | `acme/spartanburg/assembly/ga-line/LastOff/VIN`, JSON |
   | `sims.simsMqttFactory.postproduction` | MQTT topics | `acme/detroit/assembly/line1/+/PostProduction`, JSON |
   | `sims.simsFoodPlantOpcua.Filler_ProdProcessedCount` | Node values | Already installed by the Food Plant package |

3. Open **Label Designs** and click **Load sample formats**. This also creates the custom fields and the `Zpl` format.

4. **Map the topic to the label.** Open a design's Mapping tab:
   - Pick the printer.
   - Check the source, subscription or topic, and when it should print.
   - Look at the Data Mapping ("Open in the Data Mapper"): each placeholder comes from the event (`value`, `payload.<field>`, `fields.<field>` for decoded Modbus words or read tags, `topic`, `receivedAt`), a constant, a lookup table, a date format or a formula.

   Use "Test with sample", then Save.

5. **Activate the Integration flow** for the source: `labelsSignalDistilleryModbus`, `labelsSignalCheeseLogix`, `labelsSignalFoodPlantOpcua`, `labelsSignalAutoPlantMqtt` or `labelsSignalMqttFactory`.

6. **Post production in the simulator.**
   - The distillery and the cheese plant post on their own counters and wait for the acknowledgement. Without a printer, the label is recorded and the posting is still acknowledged.
   - The MQTT factory posts per cell.
   - The auto plant publishes a VIN per vehicle.

   The label appears in the History tab and on the printer.

To print from a new source, give a design a trigger on that device and add a `labelsSignal…` flow like the shipped ones: a Device Subscription node, then `executeFlow labelsOnSignal` with payload `{ "device": "<device id>", "message": $ }`.

## Tests (`npm test`)

| File | What it covers |
|---|---|
| `test/core.test.mjs` | The Code 128 table; round trips with checksums; merge and escaping; formats (GS1 check digits); MQTT wildcards; `planJobs`; design validation; the renderer. |
| `test/formats.test.mjs` | Each format renders with no warnings. Each simulator's sample message goes through normalize, match, plan and its Data Mapping flow and gives the expected values. A repeated message does not print. The VIN sample is valid per `apps/mqtt-auto-plant/src/vin.mjs`. |
| `test/flows.test.mjs` | `test/engine.mjs` runs the node graphs: real JSONata, JS nodes without Map/Set/Date, and an in-memory tenant. It covers every signal end to end (print, record, read, acknowledge, no duplicates), the no-printer and printer-error cases, inactive designs, preview, missing values, and the screen API (seed twice, list, save 1.0.0 then 1.0.1, setActive, print now, get, lookups). |
| `test/mapping.test.mjs` | One Data Mapping per design covering every placeholder; each saved mapping still gives the editor's sample result in `lib/mapping.mjs`; the diagram has every node, laid out; the mapping flow's shape. |
| `test/build.test.mjs` | Deterministic output; flow graph integrity; the JS sandbox rules; custom fields; package selections; the canvas screen, its bridge flow and page scripts, and that the page's core and renderer are the flows' own. |

## Assumed, to confirm on a tenant

- **Flow runtime:**
  - `$executeFlow` inside a transform (used only when several designs print on one message).
  - `$executeDeviceFunction` in a transform (`plcReadTags`, acknowledgements).
- **Device messages:**
  - The `plcReadTags` answer shape. `readFields` accepts `[{ tag, value }]`, a plain array in request order, or `{ tag: value }`.
  - The routing-key layout `…<subscriptionType>.sims.<device>.<key>`. Only the last segment is used.
- **Install:** a Device Subscription node deploying before its subscription exists. The flows ship inactive for this reason.
- **Concurrency:** for designs that print when a key changes, two messages for the same key at the same moment can each print, because that check only reads the last recorded label. Designs that print every N counts are safe (One label per case).
