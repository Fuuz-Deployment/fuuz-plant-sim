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
| Plant-floor address | `172.30.0.126`, hostname `zpl-printer` |
| Raw TCP (ZPL) | container `9100`; host `9126` (`ZPL_PRINTER_PROTOCOL_PORT`). Host 9100 is often taken on a PC. |
| Config UI, control API, `/api/labels` | container `8080`; host `7126` (`ZPL_PRINTER_UI_PORT`) |
| Preset | `line-printer`: device `LP-LINE1`, 203 dpi, 4 x 6 in default stock |

```
docker compose -f apps/zpl-printer/docker-compose.yml up -d --build      # from sims/; UI on http://localhost:7126
node apps/zpl-printer/src/main.mjs                                       # natively: UI :8080, ZPL :9100 (UI_PORT / PROTOCOL_PORT)
npm test                                                                 # in apps/zpl-printer
```

## The Fuuz device the learner creates

| Setting | Value |
|---|---|
| Id | `labelsZebraLine1` |
| Name | `Labels: Zebra line printer 1 (raw TCP 9100)` |
| Driver | **TCP Printer** (`tcpPrinter`, driver type `printer`) |
| Configuration | `{ "host": "172.30.0.126", "port": 9100 }` |
| Gateway | `plant-sim-gateway` |

The gateway joins the `plant-floor` network, so it reaches the printer at its plant-floor IP and real port, 9100, not at the host port.

**Prerequisite:** the `tcpPrinter` driver is **not installed** on `plant-sim-gateway` (see `sims/SIMULATOR-OPPORTUNITIES.md`). Add it to the gateway before the exercise. Without it, the device can be created but `printerPrintRaw` has nothing to send through.

To check that the printer works without Fuuz, send it a label from any host on the network:

```
printf '^XA^FO40,40^A0N,40,40^FDHELLO^FS^XZ' | ncat 172.30.0.126 9100
```

From the PC, use `localhost 9126` instead. You can also click **FEED** on the drawing, or `POST /api/print`.

## What it understands

- **Formats.** A format is `^XA … ^XZ`, in upper or lower case. One connection can carry any number of formats, and so can one TCP chunk. A format may also be split across chunks. Several jobs on one open connection are fine.
  - `^PQ` sets the number of copies. Copies count in `LabelsPrinted`.
  - A format that has no fields, only settings such as `^MN`, `^PR` or `^JUS`, is applied and not printed.
  - A format left open when the client closes the connection (no `^XZ`) is discarded and logged.
  - Nothing is sent back for a format, as on a real printer.
- **Rendering.** The renderer is the label app's own ZPL to SVG preview, `src/render.mjs`. It is a copy of `fuuz/labels/lib/render.mjs`, so the Docker image needs nothing outside this app. `test/render-sync.test.mjs` fails if the two copies drift.
  - The renderer draws `^FO ^FT ^A ^CF ^FB ^FH ^FR ^GB ^BY ^BC ^B3 ^FD ^FS ^LH ^PW ^LL`. It warns about any other command.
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

`test/render-sync.test.mjs` keeps the renderer copy identical to the label app's renderer.
