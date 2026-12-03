---
title: Create the printer device
minutes: 6
page: devices
deepLink: /system/internetOfThings/devices
routeConfirmed: false
screenshot: shots/01-print-a-label/04-printer-device.png
shot:
  show: The new device form filled in with id labelsZebraLine1, the name, driver TCP Printer, the configuration JSON and the gateway plant-sim-gateway.
  highlight: The Configuration field.
check: labels.printerDevice
---
A device in Fuuz is one piece of equipment the gateway talks to. It has a driver and a configuration. For the TCP
Printer driver, the configuration is the printer's host and port. Flows print by calling the device function
`printerPrintRaw` on this device.

## Steps

1. Click **Open Devices**, then **New**.
2. Fill in the form with the values in **Name it exactly**. Copy each value with its copy button.
3. Paste the configuration into the **Configuration** field as JSON.
4. Link the device to the gateway `plant-sim-gateway`.
5. Make sure **Active** is on. Save.
6. Click **Check my work**. Then go back to step 3 of this course and click **Check my work** there too: it now asks
   the printer for its status through the gateway.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Device | Id | `labelsZebraLine1` |
| Device | Name | `Labels: Zebra line printer 1 (raw TCP 9100)` |
| Device | Driver | `TCP Printer` |
| Device | Configuration | `{ "host": "172.30.0.126", "port": 9100 }` |
| Device | Gateway | `plant-sim-gateway` |

## You should see

**Passed**: "Device labelsZebraLine1 is a TCP Printer on plant-sim-gateway at 172.30.0.126:9100."

## If it does not work

- **its driver is ...**: you picked another driver. Edit the device and pick **TCP Printer**.
- **configuration host / port**: the configuration must be valid JSON with `host` as text and `port` as a number.
- **not linked to plant-sim-gateway**: add the gateway on the device's gateway list and save.
- The id cannot be changed after you save. If you typed it wrong, delete the device and create it again.
