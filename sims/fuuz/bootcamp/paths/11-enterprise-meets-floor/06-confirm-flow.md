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

Three things make data change flows different:

- The change is wrapped. The trigger's payload is `{ topic, headers, value }`, and the change sits in `value`:
  `{ collection, operation, before, after }`, with the row before and after the update. A test on `after.status` at
  the top level never matches.
- A flow that writes the model it watches triggers itself. This one sets the row to `confirmed`, which is a new
  change. The guard, `value.after.status = "complete"` and `value.before.status` not `"complete"`, stops the loop.
  It also skips the count flow's later updates to a row that is already complete.
- Count updates can still land after the one that completed the order, with a lower count. Take the yield from
  `value.after` of the completing change, not from a fresh read of the row.

## Steps

1. Ask Claude:

   ```
   Build an Integration data flow named bootcampFloorAutoConfirm in the module Bootcamp 301, triggered by data changes (dataChanges) of the model BootcampOrderTracker. Show me the plan and every transform first.

   - The change is in the payload's value: { collection, operation, before, after }.
   - Go on only when this change set status to "complete": value.after.status = "complete" and value.before.status is not "complete".
   - Execute Flow simsSapS4Confirm with { "order": value.after.id, "operation": "0010", "yield": value.after.producedQty }. Use value.after, not a new read of the row: a late count update can lower producedQty afterwards. It answers { ok, confirmation, counter } or { ok: false, error }, possibly inside data.
   - On ok: update the row to status "confirmed", producedQty = the yield, confirmation, confirmedAt now.
     Otherwise: status "confirmFailed", producedQty = the yield, and confirmError = SAP's message.
   - Execute Flow bootcampRecord with { "course": "floor", "kind": "autoConfirm", "ok": <ok>, "data": { "order", "yield", "confirmation", "error" } }.

   Explain how the status test keeps this flow from triggering itself in a loop. Validate, save, deploy and switch it active.
   ```

2. Read the plan, and Claude's answer about the loop. Allow it.
3. Click **Check my work**.

## What Claude should build

Data Changes (`BootcampOrderTracker`, Update) → Set Context (`value`) → If (became complete) → Execute Flow
(`simsSapS4Confirm`) → Set Context (SAP's answer) → Mutate (tracker) → Execute Flow (`bootcampRecord`). What it
records:

```
{ "course": "floor", "kind": "autoConfirm", "ok": true, "data": { "order": "1000003", "yield": 31, "confirmation": "0000000014" } }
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
- **It starts but never confirms**: the guard reads `after.status` at the top of the payload. The change is in
  `value`. Ask Claude to record the raw payload once to BootcampEvidence, look at it, then fix the guard.
- **SAP gets the same confirmation many times**: the guard is missing or tests the whole row. Switch the flow off
  first, then ask Claude to fix the test.
- **The trigger stopped after an error**: a node that fails can stop a data change trigger. Fix the node, deploy a
  new version and switch the flow on again.
