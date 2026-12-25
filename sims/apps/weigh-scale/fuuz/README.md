# Plant Sim Weigh Scale (Fuuz package)

The weigh-scale simulator in Fuuz, both ways: a live dashboard, and a settings screen that writes back to the scale
through the gateway and confirms every write by reading the scale again.

```
node package.mjs            # rebuilds ../Plant Sim Weigh Scale@<version>.fuuz from config.json and build.mjs, then lints it
node package.mjs --check    # fails unless the committed .fuuz matches (npm run check:builders in sims/)
node build.mjs              # dist/: package-data.json, definition.json, manifest.json, to read
```

The .fuuz has the layout of a Fuuz package export (manifest.json, definition.json, package-data.json) and is
reproducible: the same sources give the same bytes. The shared flows (`simsIngestHealth`, `simsDeviceDashboard`,
`simsNativeSeed`) are copied unchanged from a package already in the repo (`apps/i3x-packaging`), so
`install/check-shared-flows.mjs` sees one version of each. Change config.json (gateway, the simulator's address, the
poll rate, the ingest port) and run `node package.mjs`; bump `package.version` here and `fuuz.packageVersion` in
`install/sim.json` together.

| Record | |
|---|---|
| Module group, modules | `plantSimulators`; `simsScale` (this package), `simsShared` |
| Device `simsScaleRest` | HTTP Client, `http://host.docker.internal:7141`: the simulator's REST API on the computer fuuz-sim runs on |
| Device `simsScaleIngestServer` | HTTP Server on the gateway, port 5744, `/` answered by `simsIngestHealth` |
| Device `simsScaleIngestClient` | HTTP Client, `http://127.0.0.1:5744`: posts into the ingest server |
| Subscription `sims.simsScaleIngestServer.scale` | httpEndpoint `/scale/snapshot`, created by the flow `simsScaleSubscriptions` (the installer can't create subscriptions of a type another package already uses) |
| Flow `simsScalePoll` (Edge, bound to `sims-gateway`) | every 2 s: `GET /api/scale` → a flat snapshot (`values`: gross, net, tare, unit, stable, overload, underload, target, band, tolerance, fillPct, inTolerance, produce, fillCount, phase, feeding, ev1-ev5 ...; `quality`) → POST to `/scale/snapshot` |
| Flow `simsScaleWrite` (System) | the write-back, below |
| Flow `simsScaleRead` (System) | the read alone, whatever it is asked, for people who may not write |
| Flow `simsScaleRestLive` (Screen) | the Native tab's live stream (`fuuz/native/generic.mjs`) |
| Flows `simsIngestHealth`, `simsDeviceDashboard`, `simsNativeSeed` | shared by every simulator package |
| Screen `plantSimWeighScaleDashboard`, route `/simsScale/plantSimWeighScaleDashboard` | **Native**: weight, stability, tare, the target band and net of target, the produce output, fill count, unit, fill phase, tolerance, zero, overload / underload / feed lamps, trends, the last five events, device health and every value. **Scale settings**: the write-back form. **Event Console**: every message of the subscription |
| Roles `plantSimulators`, `plantSimulatorsOperator` and their policies | shared by every simulator package, with this screen and its menu entry (Weigh Scale): both roles run `simsScaleRead`, only the operator runs `simsScaleWrite` |

## Write-back: `simsScaleWrite`

Request (any field may be left out; strings are read as numbers):

```json
{ "action": "settings", "target": 20, "fineFeed": 1.5, "spill": 0.15, "tolPlus": 0.1, "tolMinus": 0.08,
  "tolMode": "weight", "unit": "kg", "motionBand": 2, "motionPeriod": 0.5, "latchMode": true }
{ "action": "tare" }  { "action": "zero" }  { "action": "clearTare" }  { "action": "resetLatch" }
{ "action": "presetTare", "presetTare": 0.75 }  { "action": "read" }
```

Only these fields pass (`unit` one of g, kg, lb, oz, t, custom; `tolMode` weight or percent). The flow calls the scale
through the gateway with `$executeDeviceFunction(simsScaleRest, HTTPRequest)` (`PUT /api/scale/settings`, or `POST
/api/scale/tare`, `/zero`, `/tare/clear`, `/tare/preset`, `/latch/reset`), then `GET /api/scale`, and answers

```json
{ "data": { "ok": true, "confirmed": true, "wrote": { ... }, "readBack": { ...GET /api/scale... },
            "mismatches": [], "form": { ...the settings form... }, "now": "Net **20.00 kg** · ...",
            "text": "Written and confirmed by read-back: target 20, tolPlus 0.1" } }
```

`confirmed` is true only when the read-back shows every value written (weights within half an increment of the
display unit, the rest exactly), or for an action: tare on, gross at zero, tare cleared, the preset tare, the latch
off. A value the scale refuses (`motionPeriod: 99`) or a scale it cannot reach gives `ok: false` and the reason in
`text` (its own sentence, or its code: `Refused by the scale (code I)`), and so does an action the flow doesn't know. Weights are in the display unit, or in `unit` when the same write changes it.

The Scale settings tab's buttons (Write settings, Read from scale, Tare, Zero, Clear tare, Set preset tare, Reset produce
latch) run this flow through the screen's inline flow `inline_simsScaleWriteBack`, which reads the form when it runs, and show `text` (✔ confirmed, ✖
not) and the scale's current reading under the form. The shared-data field names in the labels (sp0105 ...) are the
same settings over TCP 1701.

`apps/weigh-scale/test/fuuz.test.mjs` runs the poll flow's shape transform and this flow's JSONata against the live
simulator (the gateway's device function played by fetch) and checks that the Native tab decodes the snapshot.
