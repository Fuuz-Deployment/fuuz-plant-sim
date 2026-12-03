---
title: Make sure the gateway has the TCP Printer driver
minutes: 4
page: deviceGateways
deepLink: /system/internetOfThings/deviceGateways
routeConfirmed: false
screenshot: shots/01-print-a-label/03-add-driver.png
shot:
  show: Device Gateways list with plant-sim-gateway selected, its Drivers tab open, TCP Printer in the list of installed drivers.
  highlight: The TCP Printer row in the Drivers tab.
check: labels.driver
---
A gateway runs one driver per kind of equipment: OPC UA, EtherNet/IP, Modbus, MQTT, HTTP. A network label printer
needs the **TCP Printer** driver (`tcpPrinter`). It opens a TCP connection to port 9100 and sends the ZPL as is.

The plant-sim gateway does not always have this driver. Check it before you create the printer.

## Steps

1. Click **Open Device Gateways**.
2. Open `plant-sim-gateway`.
3. Open the drivers list of the gateway. Look for **TCP Printer**.
4. If it is missing, add the **TCP Printer** driver to the gateway and save. The gateway downloads it the next time it
   syncs. Restart the gateway container if it does not show up within two minutes.
5. Click **Check my work**.

## You should see

**Passed** once the printer device exists and answers. Before you create the device (next step), the check can only
say that the tenant offers the driver. It shows **Check** (warn) until then. That is expected.

## If it does not work

- **This tenant offers no TCP Printer driver**: ask your Fuuz administrator to enable the driver for the tenant.
- **The gateway has no TCP Printer driver**: the device exists but the gateway cannot load the driver. Add it to the
  gateway (step 4) and restart the gateway.
