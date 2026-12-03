---
title: Build the recorder flow
minutes: 8
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/09-cut-the-cord/04-recorder-flow.png
shot:
  show: Flow designer for bootcampCordRecorder (Integration) with Device Subscription on bootcamp.simsMesOpcua.MesTimeBuffered, Transform "Tick" and Execute Flow "Record"; Active on.
  highlight: The Transform expression with sourceTime.
check: cord.flow
---
Each value carries the MES time it was read at. That time, not the time Fuuz received it, tells you whether a second
is missing.

## Steps

1. Create the flow `bootcampCordRecorder` with type **Integration** (values in **Name it exactly**).
2. **Device Subscription** node: gateway `plant-sim-gateway`, device `simsMesOpcua`, subscription
   `bootcamp.simsMesOpcua.MesTimeBuffered`.
3. **Transform**, name `Tick`:

   ```
   (
     $raw := $exists(value) ? value : $;
     $t := $type($raw) = "object" ? ($exists($raw.value) ? $raw.value : $raw.tagValue) : $raw;
     { "course": "cord", "kind": "tick", "ok": true, "sourceTime": $t, "data": { "mesTime": $t } }
   )
   ```

4. **Execute Flow**, name `Record`: flow `bootcampRecord`, payload `$`.
5. Save, Deploy, and switch **Active** on.
6. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampCordRecorder` |
| Data flow | Type | `Integration` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampCordRecorder is deployed and active."
