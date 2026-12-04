---
title: Build the MES status flow
minutes: 8
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/07-web-apis/07-sim-flow.png
shot:
  show: Flow designer for bootcampMesStatusFetch with Request, Transform "Ask the MES", Execute Flow "Record" and Response; the HTTPRequest call visible.
  highlight: The HTTPRequest call in the expression.
check: webApi.simFlow
---
## Steps

1. Create the System flow `bootcampMesStatusFetch` (values in **Name it exactly**).
2. Add and connect: **Request** → **Transform** → **Execute Flow** → **Response**.
3. Transform, name `Ask the MES`:

   ```
   (
     $dev := $query({ "statement": "query { device(where: { name: { _eq: \"Bootcamp: MES simulator REST API (HTTP Client)\" } }) { edges { node { id } } } }" });
     $r := $executeDeviceFunction({ "deviceId": $dev.device.edges[0].node.id, "functionId": "HTTPRequest", "functionTimeoutSeconds": 5,
       "request": { "type": "GET", "path": "/api/device", "responseType": "text" } });
     $b := $r.response.body;
     $b := $type($b) = "string" ? $eval($b) : $b;
     {
       "course": "webApi", "kind": "webSim", "ok": ($r.error = null or $not($exists($r.error))) and $r.response.statusCode = 200,
       "data": { "state": $b.state, "running": $b.running, "uptimeS": $round($b.uptimeS), "name": $b.name, "error": $r.error }
     }
   )
   ```

   The first line looks the device up by its name: Fuuz generated its id when you added it.

4. Execute Flow, name `Record`: flow `bootcampRecord`, payload `$`.
5. Save, then Deploy.
6. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampMesStatusFetch` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampMesStatusFetch is deployed."
