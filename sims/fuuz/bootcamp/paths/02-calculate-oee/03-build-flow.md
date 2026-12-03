---
title: Build the OEE flow
minutes: 12
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/02-calculate-oee/03-build-flow.png
shot:
  show: Flow designer for bootcampOeeCalculator with four nodes in a row (Request, Transform "Read and calculate", Execute Flow "Record", Response); the Transform node's expression open.
  highlight: The Transform node and its expression editor.
check: oee.flow
---
A **System** flow runs when something calls it: a person in the designer, a schedule, a screen or another flow. It
has no trigger of its own.

## Steps

1. Click **Open Data Flows**, then **New**. Fill in the values in **Name it exactly** and create the flow.
2. In the designer, add four nodes and connect them in this order: **Request** → **Transform** → **Execute Flow** →
   **Response**.
3. Name the Transform node `Read and calculate` and give it this expression:

   ```
   (
     $wc := "ns=1;s=MES/WorkCenters/WC-MIX01/";
     $names := ["Availability", "Performance", "Quality", "OEE"];
     $r := $executeDeviceFunction({ "deviceId": "simsMesOpcua", "functionId": "opcuaRead", "functionTimeoutSeconds": 5,
       "request": [$names.{ "nodeId": $wc & $ }] });
     $val := function($x) { $type($x) = "object" ? ($exists($x.value) ? $x.value : $x.tagValue) : $x };
     $get := function($i) { $number($val($type($r.response) = "array" ? $r.response[$i] : $lookup($r.response, $wc & $names[$i]))) };
     $a := $get(0) / 100; $p := $get(1) / 100; $q := $get(2) / 100;
     {
       "course": "oee", "kind": "oeeResult", "ok": ($r.error = null or $not($exists($r.error))),
       "data": { "availability": $a, "performance": $p, "quality": $q, "oee": $a * $p * $q, "mesOee": $get(3), "error": $r.error }
     }
   )
   ```

4. Set the Execute Flow node: flow `bootcampRecord`, payload `$` (the Transform's output as is). Name it `Record`.
5. Leave Request and Response as they are.
6. Click **Save**, then **Deploy**.
7. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampOeeCalculator` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## What the expression does

- `$executeDeviceFunction` asks the gateway to run `opcuaRead` on `simsMesOpcua`. One call reads all four nodes.
- The answer comes back as `{ error, response }`. `$get` accepts both answer shapes the driver uses (a list in
  request order, or an object keyed by node id) and both value shapes (a number, or an object with `value`).
- The MES sends percentages. OEE as a ratio is `0.875 x 0.921 x 0.98 = 0.79`. Multiplying percentages without
  dividing by 100 gives 789 750, a common mistake.

## You should see

**Passed**: "bootcampOeeCalculator is deployed."

## If it does not work

- **is a Integration flow / Screen flow**: the type cannot be changed. Delete the flow and create it again as System.
- **never been deployed**: click **Deploy** in the designer, not only **Save**.
