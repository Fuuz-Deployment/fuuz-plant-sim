---
title: Build the trend flow
minutes: 8
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/04-historian/03-read-flow.png
shot:
  show: Flow designer for bootcampHistorianTrend with Request, Execute Flow "History", Transform "Summarize", Execute Flow "Record" and Response.
  highlight: The History node's payload.
check: historian.readFlow
---
## Steps

1. Create the System flow `bootcampHistorianTrend` (values in **Name it exactly**).
2. Add and connect: **Request** → **Execute Flow** → **Transform** → **Execute Flow** → **Response**.
3. First Execute Flow, name `History`: flow `simsHistorianHistory`, payload:

   ```
   { "tag": "SILO01.Level", "site": "DETROIT", "from": "-1h" }
   ```

4. Transform, name `Summarize`:

   ```
   (
     $d := $exists(data) ? data : $;
     $v := $d.points.value;
     {
       "course": "historian", "kind": "historianRead", "ok": $d.ok = true,
       "data": { "tag": $d.tag, "count": $count($v), "min": $min($v), "max": $max($v), "unit": $d.unit, "error": $d.error }
     }
   )
   ```

5. Second Execute Flow, name `Record`: flow `bootcampRecord`, payload `$`.
6. Save, then Deploy.
7. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampHistorianTrend` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampHistorianTrend is deployed."
