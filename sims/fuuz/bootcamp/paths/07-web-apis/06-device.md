---
title: Create the MES REST device
minutes: 6
page: devices
deepLink: /system/internetOfThings/devices
routeConfirmed: true
screenshot: shots/07-web-apis/06-device.png
shot:
  show: Devices list with the Add Device dialog on its second page, Add Device Configuration, the name Bootcamp MES simulator REST API (HTTP Client) and the configuration JSON with baseUrl http://172.30.0.12:8080.
  highlight: The Configuration Data editor.
check: webApi.device
---
The MES simulator's REST API listens on the plant network only. The cloud cannot reach it; the gateway can. An
**HTTP Client** device on the gateway is the bridge: flows call `HTTPRequest` on the device, and the gateway makes
the HTTP call locally.

## Steps

1. Click **Open Devices**, then **Add Device** (the button with the plus sign and a small arrow). Do not use
   **Create**: Add Device also links the device to the gateway, Create does not.
2. First page, **Add Device**:
   - **Device Driver**: type `HTTP Client` and pick it.
   - **Device Gateway**: type `plant-sim-gateway` and pick it.
   - Click the arrow.
3. Second page, **Add Device: Configuration**:
   - **Device Name**: the name in **Name it exactly**.
   - Open **Configuration Data** (click its arrow), click into the editor, select all and paste:

     ```
     {
       "baseUrl": "http://172.30.0.12:8080",
       "headers": { "Accept": "application/json" }
     }
     ```

   - Click the plus button. The device is listed, **Active** is on.
4. Click **Check my work**. It also calls `GET /api/health` through your device.

Fuuz gives the device a generated id; there is no Id field in the form. The check and your flow (next step) find the
device by its name, so copy the name exactly.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Device | Name | `Bootcamp: MES simulator REST API (HTTP Client)` |
| Device | Driver | `HTTP Client` |
| Device | Gateway | `plant-sim-gateway` |
| Device | Base URL | `http://172.30.0.12:8080` |

## You should see

**Passed**: "Bootcamp: MES simulator REST API (HTTP Client) is an HTTP Client on the gateway and the MES simulator answers."

## If it does not work

- **A record already exists in the Device model with the unique field value name**: a device with this name is there
  already. Open it and check it instead of adding another one.
- **not linked to plant-sim-gateway**: you used **Create** instead of **Add Device**. Open the device, **Connected
  Gateways** tab, click the plus button, pick `plant-sim-gateway` and confirm.
- **GET /api/health failed**: the gateway is not on the `plant-floor` network, or the MES simulator is stopped.
- Do not use `http://localhost:7012`. That is the address from your PC; the gateway runs in its own container.
