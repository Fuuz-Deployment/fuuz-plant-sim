---
title: Create the printer device
minutes: 6
page: devices
deepLink: /system/internetOfThings/devices
routeConfirmed: true
screenshot: shots/01-print-a-label/04-printer-device.png
shot:
  show: Devices list with the Add Device dialog on its second page, Add Device Configuration, the name Labels Zebra line printer 1 (raw TCP 9100) and the configuration JSON with host 172.30.0.126 and port 9100.
  highlight: The Configuration Data editor.
check: labels.printerDevice
---
A device in Fuuz is one piece of equipment the gateway talks to. It has a driver and a configuration. For the TCP
Printer driver, the configuration is the printer's host and port. Flows print by calling the device function
`printerPrintRaw` on this device.

## Steps

1. Click **Open Devices**, then **Add Device** (the button with the plus sign and a small arrow). Do not use
   **Create**: Add Device also links the device to the gateway, Create does not.
2. First page, **Add Device**:
   - **Device Driver**: type `TCP Printer` and pick it.
   - **Device Gateway**: type `plant-sim-gateway` and pick it.
   - Click the arrow.
3. Second page, **Add Device: Configuration**:
   - **Device Name**: the name in **Name it exactly**.
   - Open **Configuration Data** (click its arrow), click into the editor, select all and paste:

     ```
     { "host": "172.30.0.126", "port": 9100 }
     ```

   - Click the plus button. The device is listed, **Active** is on.
4. Click **Check my work**. Then go back to step 3 of this course and click **Check my work** there too: it now asks
   the printer for its status through the gateway.

Fuuz gives the device its id (a generated one such as `cmx91p4pz3acr017bbc0o4nc6`); there is no Id field in the form.
The checks, the label design and the flows find the device by its name, so copy the name exactly.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Device | Name | `Labels: Zebra line printer 1 (raw TCP 9100)` |
| Device | Driver | `TCP Printer` |
| Device | Gateway | `plant-sim-gateway` |
| Device | Configuration | `{ "host": "172.30.0.126", "port": 9100 }` |

## You should see

**Passed**: "Device Labels: Zebra line printer 1 (raw TCP 9100) is a TCP Printer on plant-sim-gateway at
172.30.0.126:9100."

## If it does not work

- **A record already exists in the Device model with the unique field value name**: a device with this name is there
  already. Device names are unique. Open the existing device and check it instead of adding another one.
- **its driver is ...**: you picked another driver. A device's driver cannot be changed: delete the device and add it
  again.
- **configuration host / port**: the configuration must be valid JSON with `host` as text and `port` as a number.
  Fix it on the device's **Details** tab and save.
- **not linked to plant-sim-gateway (Connected Gateways tab)**: you used **Create** instead of **Add Device**. Open the
  device, **Connected Gateways** tab, click the plus button, pick `plant-sim-gateway` and confirm.
