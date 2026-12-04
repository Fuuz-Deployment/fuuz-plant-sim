---
title: Make sure the gateway has the TCP Printer driver
minutes: 4
page: deviceDrivers
deepLink: /system/internetOfThings/deviceDrivers
routeConfirmed: true
screenshot: shots/01-print-a-label/03-add-driver.png
shot:
  show: Device Drivers list filtered on the name TCP Printer, with the tcpPrinter row (type Printer).
  highlight: The TCP Printer row.
check: labels.driver
---
A gateway runs one driver per kind of equipment: OPC UA, EtherNet/IP, Modbus, MQTT, HTTP. A network label printer
needs the **TCP Printer** driver (`tcpPrinter`). It opens a TCP connection to port 9100 and sends the ZPL as is.

Drivers belong to the tenant, not to one gateway: a gateway downloads a driver when a device that uses it is linked
to the gateway. Check that the tenant offers the driver before you create the printer.

## Steps

1. Click **Open Device Drivers**.
2. Type `TCP Printer` in the **Name** filter and click the magnifier. The row `tcpPrinter`, type **Printer**, is listed.
3. There is nothing to add on the gateway. It downloads the driver when you link the printer device to it (next step).
4. Click **Check my work**.

## You should see

**Passed** once the printer device exists and answers. Before you create the device (next step), the check can only
say that the tenant offers the driver. It shows **Check** (warn) until then. That is expected.

## If it does not work

- **This tenant offers no TCP Printer driver**: ask your Fuuz administrator to enable the driver for the tenant.
- **The gateway has no TCP Printer driver**: the device exists but the gateway has not loaded the driver yet. After a
  gateway starts or updates it downloads its drivers, which can take several minutes. Wait five minutes, then restart
  the gateway container if it still does not answer.
