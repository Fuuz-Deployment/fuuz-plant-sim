---
title: Build the mapper flow
minutes: 12
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/06-data-mapping/05-flow.png
shot:
  show: Flow designer for bootcampPostingMapper (Integration) with Device Subscription on sims.simsMqttFactory.uns, Transform "Decode", If/Else "PostProduction?", Data Mapping node, Transform "Evidence" and Execute Flow "Record".
  highlight: The If/Else condition and the Data Mapping node.
check: mapping.flow
---
The `uns` subscription carries every topic of the factory. The flow decodes each message, keeps only
PostProduction, maps it and records the result.

## Steps

1. Create the flow `bootcampPostingMapper` with type **Integration** (values in **Name it exactly**).
2. **Device Subscription** node: gateway `plant-sim-gateway`, device `simsMqttFactory`, subscription
   `sims.simsMqttFactory.uns`.
3. **Transform**, name `Decode`:

   ```
   (
     $raw := $exists(value) ? value : $;
     $raw := $type($raw) = "string" ? $eval($raw) : $raw;
     $msg := $exists($raw.parsedValue) ? $raw.parsedValue : ($type($raw.message) = "string" ? $eval($raw.message) : $raw.message);
     { "topic": $raw.topic, "message": $msg }
   )
   ```

4. **If/Else**, name `PostProduction?`:

   ```
   $type(topic) = "string" and $contains(topic, /\/PostProduction$/)
   ```

   Leave the false branch empty: other messages stop here.
5. On the true branch, a **Data Mapping** node with the mapping `bootcampPostingToProductionRecord`.
6. **Transform**, name `Evidence`:

   ```
   { "course": "mapping", "kind": "mapped", "ok": true, "data": $ }
   ```

7. **Execute Flow**, name `Record`: flow `bootcampRecord`, payload `$`.
8. Save, Deploy, and switch **Active** on.
9. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampPostingMapper` |
| Data flow | Type | `Integration` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampPostingMapper is deployed and active."
