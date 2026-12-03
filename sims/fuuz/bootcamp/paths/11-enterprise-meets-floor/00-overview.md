---
course: floor
number: 11
courseTitle: Enterprise meets plant floor
summary: With Claude building over MCP, pull released orders from SAP S/4HANA, count production from the filler on the plant floor, and confirm each order back to SAP the moment it is done.
sims: [sap-s4hana, opcua-food-plant]
packages: [Plant Sim SAP S/4HANA, Plant Sim OPC UA Food Plant]
prereqs: [gateway.online, pkg.sapS4, device.sapS4, erp.reachable, pkg.foodPlant, device.foodPlant]
title: What you will build
minutes: 4
check: self.read
---
The ERP knows **what** to make: the released production orders, their quantities and due dates. The plant floor
knows **how much** has been made: the filler counts every bottle. Neither knows both. You build the small tracker that
joins them and closes the loop:

1. **Pull** the released orders from SAP into an order tracker (request/response).
2. **Start** one order on the filler line (request/response).
3. **Count**: every change of the filler's counter adds to the running order (event driven, from the plant floor).
4. **Confirm**: when an order reaches its quantity, the tracker row changes, and that change posts the production
   confirmation to SAP (event driven, from a data change).

| You build | Type | Triggered by | Records |
|---|---|---|---|
| `BootcampOrderTracker`, `BootcampProductionCount` | Data models | | |
| `bootcampFloorOrderPull` | System flow | a request | kind `orderPull` |
| `bootcampFloorOrderStart` | System flow | a request | kind `orderStart` |
| `bootcampFloorCount` | Integration flow | the filler counter (device subscription) | kind `orderComplete` |
| `bootcampFloorAutoConfirm` | Integration flow | a change of a `BootcampOrderTracker` row | kind `autoConfirm` |

You do not drag nodes this time. **Claude builds each piece over MCP** from the prompt in the step, and you review
and verify it. Every step gives you the prompt to copy, what Claude should build, and how to check it.

You need course 10 first: Claude Code connected to this tenant with an API key whose user may create data models
and flows. Courses 3 (ERP push and pull) and 8 (notifications) cover the same nodes by hand, if you want to see them
built that way.

> Note: Review before you allow. Claude asks before every tool call. For anything that creates or changes, read what
> it is about to send. The prompts ask Claude to show you its plan first.
