# ZPL label printer simulator

A 4-inch industrial thermal transfer label printer on raw TCP 9100, for the training scenario **"Set up an integration to print a label"** (the Plant Sim Labels app, `sims/fuuz/labels`).

It prints every ZPL format it receives. "Printing" here means three things:

- The format is rendered to SVG.
- The label is stored in memory with its time, the sender's IP address and the raw ZPL. The last 50 labels are kept.
- The label shows in the Live View, coming out of the printer.

The printer answers `~HS` host status, and a trainer can put it into paper out, ribbon out, head open, paused or offline.

It is built on the shared simulator core, so it has the same UI as every other simulator: Device & Rates, Tags, Faults, Alarms, Scenarios, Clients, Protocol Log and Config. The Live View has its own drawing of the printer. The drawing is an original illustration, not vendor artwork.

| | |
|---|---|
| Where it runs | On your computer, in the fuuz-sim app; the Fuuz gateway (in Docker) reaches it at `host.docker.internal` |
| Raw TCP (ZPL) | `9126` in the fuuz-sim app (`PROTOCOL_PORT`, default 9100). 9100 is often taken on a PC. |
| Config UI, control API, `/api/labels` | `7126` in the fuuz-sim app (`UI_PORT`, default 8080) |
| Preset | `line-printer`: device `LP-LINE1`, 203 dpi, 4 x 6 in default stock |

Install: the fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator; pick
ZPL label printer in the setup wizard and turn it on in the dashboard.

From source (Node.js 22.18 or later; it runs the TypeScript in `src/` directly and `npm run typecheck` in `sims/` type-checks it):

```
npm ci
PRESET=line-printer UI_PORT=7126 PROTOCOL_PORT=9126 npm start   # as the fuuz-sim app runs it
node src/main.ts                                                # UI :8080, ZPL :9100 (UI_PORT / PROTOCOL_PORT)
npm test
```

`ADVERTISE_HOST` (localhost) is the host the page shows clients.

## The Fuuz device the learner creates

| Setting | Value |
|---|---|
| Id | `labelsZebraLine1` |
| Name | `Labels: Zebra line printer 1 (raw TCP 9126)` |
| Driver | **TCP Printer** (`tcpPrinter`, driver type `printer`) |
| Configuration | `{ "host": "host.docker.internal", "port": 9126 }` |
| Gateway | `sims-gateway` |

The gateway runs in Docker and the printer on the host, so the gateway reaches it at `host.docker.internal` and the port the fuuz-sim app gives it, 9126.

**Prerequisite:** the `tcpPrinter` driver is **not installed** on `sims-gateway` (see `sims/SIMULATOR-OPPORTUNITIES.md`). Add it to the gateway before the exercise. Without it, the device can be created but `printerPrintRaw` has nothing to send through.

To check that the printer works without Fuuz, send it a label from the PC:

```
printf '^XA^FO40,40^A0N,40,40^FDHELLO^FS^XZ' | ncat localhost 9126
```
 You can also click **FEED** on the drawing, or `POST /api/print`.

## What it understands

- **Formats.** A format is `^XA … ^XZ`, in upper or lower case. One connection can carry any number of formats, and so can one TCP chunk. A format may also be split across chunks. Several jobs on one open connection are fine.
  - `^PQ` sets the number of copies. Copies count in `LabelsPrinted`.
  - A format that has no fields, only settings such as `^MN`, `^PR` or `^JUS`, is applied and not printed.
  - A format left open when the client closes the connection (no `^XZ`) is discarded and logged. So is one that passes 8 MB without its end, and a `~DG` graphic likewise.
  - Nothing is sent back for a format, as on a real printer.
- **Rendering.** The renderer is the label app's own ZPL to SVG preview, `src/render.ts`. It is a copy of `fuuz/labels/lib/render.mjs` with TypeScript types added (the same code), so the simulator needs nothing outside this app. Keep the two in step when either changes.
  - The renderer draws `^FO ^FT ^A ^CF ^FB ^FH ^FR ^GB ^BY ^BC ^B3 ^FD ^FS ^LH ^PW ^LL`. It warns about any other command.
  - `^FH` hex runs are read as UTF-8 (`^CI28`), else one character per byte. A barcode is drawn to 255 characters.
  - Fonts are approximate. Bars, boxes and positions are exact.
  - The printer adds its own warning when `^PW` is wider than its printhead. For example, the 300 dpi VIN tag on this 203 dpi printer was designed for another resolution.
- **Host commands.** These are acted on at once, even while the printer is paused:

  | Command | What the printer does |
  |---|---|
  | `~HS` | Host status: three `<STX>…<ETX><CR><LF>` lines. Line 1 has paper out (field b), pause (c), label length in dots (d), formats in the buffer (e), buffer full (f) and partial format (h). Line 2 has head up (o), ribbon out (p), thermal transfer (q) and labels remaining in the batch (u). |
  | `~HI` | Model, firmware, dots per mm, memory |
  | `~HQES` | Error status. Bits: 1 paper out, 2 ribbon out, 4 head open. |
  | `~HQSN` | Serial number |
  | `~JA` | Cancel every format not yet printed |
  | `~PP` / `~PS` | Pause / resume (the `Paused` condition) |
  | `~JR` | Cancel all and resume |

  Other `~` commands are ignored and logged. Changed prefixes (`^CC`, `~CT`) and stored formats (`^DF`, `^XF`) are not supported.

## Conditions and faults

| Condition | How to set it | Effect | Alarm |
|---|---|---|---|
| Paper out | Tag `PaperOut`, Live View button, scenario "Paper runs out", or state `PaperOut` on Device & Rates | Formats are **accepted and held** in the receive buffer. They print in order when the condition is cleared. | `PAPER_OUT` |
| Ribbon out | Tag `RibbonOut`, … | The same. In direct thermal mode (setting `thermalTransfer` off), a ribbon out does not stop printing. | `RIBBON_OUT` |
| Head open | Tag `HeadOpen`, … | Held | `HEAD_OPEN` |
| Paused | Tag `Paused`, the **PAUSE** key, `~PP`, or Device **Stop** (or the core `notRunning` fault) | Held. Resume with `~PS`, the key, the tag or **Run**. | `PAUSED` (Paused tag only) |
| Offline | Tag `Offline`, … | Port 9100 **refuses** new connections and drops open ones. Formats already received still print. | `OFFLINE` |

The core's device faults on the Faults page also apply:

- **Power off** closes port 9100.
- **Comm loss** and **flapping** drop connections.
- **Refuse** refuses new connections.
- **Latency** delays processing.
- **Protocol error** discards the affected formats as corrupt data.

While a condition is active:

- `~HS` and `~HQES` report it.
- `Status` and the device state show it.
- Its alarm is active.
- The tower light turns red, or amber for paused.

The receive buffer holds `maxQueue` formats (100 by default). More formats are discarded, and the discard is logged. Setting a state on Device & Rates sets the matching condition. Setting `Ready` clears them all.

## Tags

| Tag | Meaning |
|---|---|
| `PaperOut`, `RibbonOut`, `HeadOpen`, `Paused`, `Offline` | The conditions (bool, writable) |
| `Status` | `READY`, `PRINTING`, `PAUSED`, `PAPER OUT`, `RIBBON OUT`, `HEAD OPEN` or `OFFLINE` |
| `QueueLength` | Formats received and not yet printed |
| `LabelsPrinted`, `FormatsPrinted`, `FormatsReceived` | Counters. `LabelsPrinted` includes `^PQ` copies. |
| `LastLabelId`, `LastLabelAt`, `LastClient`, `LastQuantity`, `LastWarnings` | The last printed label |

Settings (Device & Rates): `dpi`, `widthIn` and `lengthIn` (used when a format has no `^PW` / `^LL`), `printMsPerLabel` (default 400 ms), `keepLabels` (50), `maxQueue` (100), `maxClients` (8) and `thermalTransfer`.

## REST API (UI port, next to the core's control API)

| | |
|---|---|
| `GET /api/labels` | Printed labels, newest first. `?limit=` (default 50), `?since=<id>` (only newer labels), `?svg=1` (include the SVG). Each label has `id`, `receivedAt`, `printedAt`, `client`, `quantity`, `widthDots`, `heightDots`, `dpi`, `fields`, `data` (the texts and barcode texts), `warnings`, `zpl` and `svgUrl`. The response also carries the printer `status`. |
| `GET /api/labels/:id.svg` | The rendering (`image/svg+xml`). `:id` may be `latest`. |
| `GET /api/labels/:id` | One label as JSON, SVG included |
| `GET /api/labels/queue` | The label printing now and the formats held in the buffer |
| `GET /api/printer` | Status, counters and the `~HS` answer |
| `POST /api/print` | `{ zpl }`, handled as if it arrived on port 9100 |
| `POST /api/queue/cancel` | `~JA` |
| `POST /api/reset` | Clears the labels, the buffer and the counters. `{ "conditions": true }` also clears the five conditions. |

For a Bootcamp prerequisite check, `GET /api/labels?since=<id>` tells whether a new label arrived, and its `data` and `client` say what it was and who sent it.

## Tests (`npm test`, node:test)

`test/printer.test.mjs` sends everything over a real TCP socket. It covers:

- The five label app formats, merged with their sample values. Each one is stored and rendered with no renderer warnings (the VIN tag gets the printhead warning).
- `^PQ`.
- Several formats and jobs on one connection, split across chunks.
- Settings-only and unterminated formats.
- `~HS`, `~HI` and `~HQES`.
- Paper out, head open, ribbon out and paused holding formats, then printing them.
- `~JA`, `~PP` and `~PS`.
- Device Stop.
- Offline and power off.
- The REST API.

`test/schemas.test.mjs` covers the Effect Schemas at the edges: env, settings (every preset's settings pass), `hs` addresses, and the `/api/print`, `/api/reset` and `/api/labels` inputs.

`fuuz/labels/test/render-sync.test.mjs` renders every sample label format with the label app's renderer (`fuuz/labels/lib/render.mjs`) and with `src/render.ts`, and fails if they differ: a change to one goes to the other.
