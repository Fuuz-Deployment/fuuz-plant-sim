---
title: Build the write-back flow
minutes: 10
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/04-historian/05-write-flow.png
shot:
  show: Flow designer for bootcampHistorianWriteback (Integration) with a Device Subscription node on sims.simsFoodPlantOpcua.SILO1_Level, a Transform "To historian row" and an Execute Flow "Write"; Active switched on.
  highlight: The Device Subscription node's settings and the Active switch.
check: historian.writeFlow
---
An **Integration** flow starts from a device subscription. The gateway sends each new value to Fuuz, and the flow
runs once per value. Here every new silo level from the food plant goes straight into the historian under a new tag.

## Steps

1. Create the flow `bootcampHistorianWriteback` with type **Integration** (values in **Name it exactly**).
2. Add a **Device Subscription** node. Pick gateway `plant-sim-gateway`, device `simsFoodPlantOpcua` and the
   subscription `sims.simsFoodPlantOpcua.SILO1_Level`.
3. Add a **Transform**, name `To historian row`:

   ```
   (
     $raw := $exists(value) ? value : $;
     $v := $type($raw) = "object" ? ($exists($raw.value) ? $raw.value : $raw.tagValue) : $raw;
     { "site": "DETROIT", "tag": "SILO01.LevelFromFuuz", "value": $number($v), "unit": "%" }
   )
   ```

4. Add an **Execute Flow**, name `Write`: flow `simsHistorianWrite`, payload `$`.
5. Connect them: Device Subscription → Transform → Execute Flow.
6. Save, Deploy, and switch **Active** on.
7. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampHistorianWriteback` |
| Data flow | Type | `Integration` |
| Data flow | Module | `Bootcamp 301` |
| Historian tag | Tag | `SILO01.LevelFromFuuz` |
| Historian tag | Site | `DETROIT` |

## Why a new tag

`SILO01.Level` already exists in the historian, written by the plant. Writing Fuuz's copy under its own name keeps
the two apart, and `simsHistorianWrite` marks every row with `source = fuuz`.

## You should see

**Passed**: "bootcampHistorianWriteback is deployed and active."
