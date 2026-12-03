---
title: Build the weather flow
minutes: 8
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/07-web-apis/04-weather-flow.png
shot:
  show: Flow designer for bootcampWeatherFetch with Request, HTTP node "Open-Meteo" set to connection bootcampOpenMeteo, Transform "Shape", Execute Flow "Record" and Response.
  highlight: The HTTP node's connection, method and path.
check: webApi.weatherFlow
---
## Steps

1. Create the System flow `bootcampWeatherFetch` (values in **Name it exactly**).
2. Add and connect: **Request** → **HTTP** → **Transform** → **Execute Flow** → **Response**.
3. HTTP node, name `Open-Meteo`: connection `bootcampOpenMeteo`, method `GET`, path (an expression, keep the quotes):

   ```
   "/v1/forecast?latitude=37.81&longitude=-85.47&current=temperature_2m,relative_humidity_2m"
   ```

4. Transform, name `Shape`:

   ```
   (
     $b := $exists(body) ? body : $;
     $b := $type($b) = "string" ? $eval($b) : $b;
     {
       "course": "webApi", "kind": "webWeather", "ok": $exists($b.current),
       "data": { "temperatureC": $b.current.temperature_2m, "humidity": $b.current.relative_humidity_2m, "observedAt": $b.current.time }
     }
   )
   ```

5. Execute Flow, name `Record`: flow `bootcampRecord`, payload `$`.
6. Save, then Deploy.
7. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampWeatherFetch` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampWeatherFetch is deployed."
