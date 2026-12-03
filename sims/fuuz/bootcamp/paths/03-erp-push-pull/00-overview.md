---
course: erp
number: 3
courseTitle: ERP push and pull
summary: Pull released production orders from SAP S/4HANA, post a production confirmation back, and handle the error SAP returns when the order does not exist.
sims: [sap-s4hana]
packages: [Plant Sim SAP S/4HANA]
prereqs: [gateway.online, pkg.sapS4, device.sapS4, erp.reachable]
title: What you will build
minutes: 3
check: self.read
---
Most plant integrations talk to an ERP in two directions:

- **Pull**: the ERP plans the work. The plant reads the released production orders.
- **Push**: the plant reports what it made. The ERP books the yield, the scrap and the goods movements.

The SAP S/4HANA simulator answers the same OData V2 services a real S/4HANA system does. The Plant Sim SAP S/4HANA
package installs the device `simsSapS4` and a set of flows that wrap the calls (logon, CSRF token, error messages).
You build on those flows:

| You build | It calls | It records |
|---|---|---|
| `bootcampErpPullOrders` | `simsSapS4OrderList` | kind `erpPull`: how many released orders, the first five |
| `bootcampErpPushConfirmation` | `simsSapS4Confirm` | kind `erpPush`: SAP's confirmation number, or SAP's error |

Both are System flows in module Bootcamp 301 and end with `bootcampRecord`.

> Note: This is a simulator. Nothing reaches a real SAP system.
