---
title: Pull the released orders (request/response)
minutes: 12
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
check: floor.pulled
---
The first flow asks SAP for the released orders and keeps them in the tracker. It is **request/response**: a caller
(you, a screen, another flow) sends a request and waits for the answer.

It reuses `simsSapS4OrderList` from the SAP package, which answers `{ data: { ok, count, orders } }` with each order's
`order`, `material`, `quantity`, `unit`, `finish` and `status`, the list of SAP system statuses.

An order that SAP has technically completed still lists `REL` next to `TECO`, so asking for `REL` is not enough: the
flow skips orders that also show `TECO`, `CLSD` or `DLFL`. SAP refuses confirmations for those.

## Steps

1. Ask Claude:

   ```
   Build a System data flow named bootcampFloorOrderPull in the module Bootcamp 301. Show me the nodes and every transform before you save it.

   - Request: optional plant (default "1000").
   - Execute Flow simsSapS4OrderList with { "plant": <plant>, "status": "REL" }. Its answer is { data: { ok, count, orders } } or that object without data; handle both.
   - Keep only the orders whose status list has none of TECO, CLSD and DLFL.
   - Upsert each of those into BootcampOrderTracker: id = order, material, plant, unit, targetQty = quantity, sapFinish = finish. New rows get status "open" and producedQty 0. For rows that already exist, update only material, unit and sapFinish: do not change status, targetQty, producedQty, startCounter or lastCounter.
   - Execute Flow bootcampRecord with { "course": "floor", "kind": "orderPull", "ok": <SAP ok>, "data": { "count": <orders kept>, "orders": <the first five order numbers>, "error": <SAP error if any> } }.
   - Response: { ok, count }.

   Validate every GraphQL statement, save, deploy, then run it once and show me the answer.
   ```

2. Read the plan. Check the upsert leaves existing rows' status alone, then allow it.
3. If Claude cannot run flows on your tenant (it can build and deploy them, but not every tenant gives it a tool
   to execute one), run it yourself in the designer:
   1. In **Data Flows**, open `bootcampFloorOrderPull`.
   2. From **Toolbox** > **Debugging**, drag a **Source** node onto the canvas.
   3. Connect its output to the input of the node after **Request**.
   4. Select the Source node, set **Payload** to `{}`, and click the play button above it.
   5. The **Console** shows every node's input and output.

   You run the other System flows of this course the same way.
4. Ask Claude: `Query BootcampOrderTracker and list the orders with status, targetQty and sapFinish.`
5. Click **Check my work**.

## What Claude should build

Request → Execute Flow (`simsSapS4OrderList`) → Transform → Mutate (upsert `BootcampOrderTracker`) → Execute Flow
(`bootcampRecord`) → Response. What it records, for comparison:

```
{ "course": "floor", "kind": "orderPull", "ok": true, "data": { "count": 4, "orders": ["1000003", "1000004", "1000005", "1000006"] } }
```

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampFloorOrderPull` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "Pulled 4 released orders from SAP into BootcampOrderTracker (first: 1000003)." The count depends on the
simulator's data.

## If it does not work

- **`Field "x" is not defined by type "BootcampOrderTrackerCreateInput"`**: the upsert sends a field the model does
  not have, and the whole payload is refused. Ask Claude to send only the model's fields.
- **Running it twice resets orders to open, or puts SAP's quantity back on a running order**: the upsert's update
  part sets status or targetQty. Ask Claude to update only material, unit and sapFinish.
- **Later, SAP answers "System status TECO is active"**: the order was technically completed in SAP and still came
  through the `REL` filter. Ask Claude to skip orders whose status list contains `TECO`, `CLSD` or `DLFL`.
- **count 0**: no order of plant 1000 is released. Restart the S/4HANA simulator to reset its data.
