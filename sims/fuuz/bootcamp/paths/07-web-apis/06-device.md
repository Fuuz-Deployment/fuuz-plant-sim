---
title: Create the MES REST device
minutes: 6
page: devices
deepLink: /system/internetOfThings/devices
routeConfirmed: false
screenshot: shots/07-web-apis/06-device.png
shot:
  show: New device form with id bootcampMesRestApi, driver HTTP Client, configuration with baseUrl http://172.30.0.12:8080, gateway plant-sim-gateway.
  highlight: The Configuration field.
check: webApi.device
---
The MES simulator's REST API listens on the plant network only. The cloud cannot reach it; the gateway can. An
**HTTP Client** device on the gateway is the bridge: flows call `HTTPRequest` on the device, and the gateway makes
the HTTP call locally.

## Steps

1. Click **Open Devices**, then **New**.
2. Fill in the values in **Name it exactly**. Configuration:

   ```
   { "baseUrl": "http://172.30.0.12:8080", "headers": { "Accept": "application/json" } }
   ```

3. Link it to the gateway `plant-sim-gateway`. **Active** on. Save.
4. Click **Check my work**. It also calls `GET /api/health` through your device.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Device | Id | `bootcampMesRestApi` |
| Device | Name | `Bootcamp: MES simulator REST API (HTTP Client)` |
| Device | Driver | `HTTP Client` |
| Device | Base URL | `http://172.30.0.12:8080` |
| Device | Gateway | `plant-sim-gateway` |

## You should see

**Passed**: "bootcampMesRestApi is an HTTP Client on the gateway and the MES simulator answers."

## If it does not work

- **GET /api/health failed**: the gateway is not on the `plant-floor` network, or the MES simulator is stopped.
- Do not use `http://localhost:7012`. That is the address from your PC; the gateway runs in its own container.
