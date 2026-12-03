---
title: Confirm to SAP on a data change (event driven)
minutes: 15
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
check: floor.confirmFlow
---
When the count flow sets an order to `complete`, that **change of a row** is an event too. An Integration flow with
a **Data Changes** trigger on `BootcampOrderTracker` starts on it and posts the production confirmation to SAP.

Two things make data change flows different:

- An update trigger carries `before` and `after`, and `after` holds **only the keys that changed**. Test
  `after.status = "complete"`, not the whole row: read the row for the rest.
- A flow that writes the model it watches triggers itself. This one sets the row to `confirmed`, which is a new
  change. The `status = "complete"` test is the guard that stops the loop.

## Steps

1. Ask Claude:

   ```
   Build an Integration data flow named bootcampFloorAutoConfirm in the module Bootcamp 301, triggered by data changes (dataChanges) of the model BootcampOrderTracker. Show me the plan and every transform first.

   - Go on only when the change sets status to "complete" (after.status = "complete"). After an update, "after" holds only the changed keys, so read the whole row by its id.
   - Execute Flow simsSapS4Confirm with { "order": <id>, "operation": "0010", "yield": <producedQty> }. It answers { ok, confirmation, counter } or { ok: false, error }, possibly inside data.
   - On ok: update the row to status "confirmed", confirmation, confirmedAt now.
     Otherwise: status "confirmFailed" and confirmError = SAP's message.
   - Execute Flow bootcampRecord with { "course": "floor", "kind": "autoConfirm", "ok": <ok>, "data": { "order", "yield", "confirmation", "error" } }.

   Explain how the status test keeps this flow from triggering itself in a loop. Validate, save, deploy and switch it active.
   ```

2. Read the plan, and Claude's answer about the loop. Allow it.
3. Click **Check my work**.

## What Claude should build

Data Changes (`BootcampOrderTracker`) → If (`after.status = "complete"`) → Query (the row) → Execute Flow
(`simsSapS4Confirm`) → Transform → Mutate (tracker) → Execute Flow (`bootcampRecord`). What it records:

```
{ "course": "floor", "kind": "autoConfirm", "ok": true, "data": { "order": "1000003", "yield": 31, "confirmation": "00000014" } }
```

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampFloorAutoConfirm` |
| Data flow | Type | `Integration` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampFloorAutoConfirm is deployed and active."

## If it does not work

- **The flow never starts**: data change capture is off on `BootcampOrderTracker`. Ask Claude to turn it on and
  redeploy the model.
- **SAP gets the same confirmation many times**: the guard is missing or tests the whole row. Switch the flow off
  first, then ask Claude to fix the test.
- **The trigger stopped after an error**: a node that fails can stop a data change trigger. Fix the node, deploy a
  new version and switch the flow on again.
