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
`order`, `material`, `quantity`, `unit` and `finish`.

## Steps

1. Ask Claude:

   ```
   Build a System data flow named bootcampFloorOrderPull in the module Bootcamp 301. Show me the nodes and every transform before you save it.

   - Request: optional plant (default "1000").
   - Execute Flow simsSapS4OrderList with { "plant": <plant>, "status": "REL" }. Its answer is { data: { ok, count, orders } } or that object without data; handle both.
   - Upsert each order into BootcampOrderTracker: id = order, material, plant, unit, targetQty = quantity, sapFinish = finish. New rows get status "open" and producedQty 0. Do not change status, producedQty or lastCounter of rows that already exist.
   - Execute Flow bootcampRecord with { "course": "floor", "kind": "orderPull", "ok": <SAP ok>, "data": { "count": <orders from SAP>, "orders": <the first five order numbers>, "error": <SAP error if any> } }.
   - Response: { ok, count }.

   Validate every GraphQL statement, save, deploy, then run it once and show me the answer.
   ```

2. Read the plan. Check the upsert leaves existing rows' status alone, then allow it.
3. If Claude cannot run flows in your environment, open the flow in **Data Flows** and run it with `{}`.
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
- **Running it twice resets orders to open**: the upsert's update part sets status. Ask Claude to leave status out of
  the update.
- **count 0**: no order of plant 1000 is released. Restart the S/4HANA simulator to reset its data.
