---
title: Start an order on the line (request/response)
minutes: 8
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
check: floor.started
---
The filler runs one order at a time. This flow puts an order on the line: it becomes `running`, and the counter
starts from zero. For the class, you can pass a smaller target so the order completes in a few minutes instead of
hours.

## Steps

1. Ask Claude:

   ```
   Build a System data flow named bootcampFloorOrderStart in the module Bootcamp 301. Show me the plan first.

   - Request: { order (required), target (optional number) }.
   - Read the BootcampOrderTracker row with id = order. If it does not exist or its status is not "open", respond { ok: false, error } and record that (below) with ok false.
   - Set any other row with status "running" back to "open".
   - Update the order: status "running", producedQty 0, startCounter null, lastCounter null, and targetQty = target when target is given.
   - Execute Flow bootcampRecord with { "course": "floor", "kind": "orderStart", "ok": true, "data": { "order": <order>, "target": <targetQty> } }.
   - Response: { ok, order, target }.

   Validate, save and deploy it.
   ```

2. Pick an order from step 3 and start it with a target of 30. Ask Claude to run the flow, or run it from a
   **Source** node in the designer (step 3) with:

   ```
   { "order": "1000003", "target": 30 }
   ```

3. Ask Claude: `Which BootcampOrderTracker row is running, and what is its target?`
4. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampFloorOrderStart` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "Order 1000003 is on the line, target 30."

## If it does not work

- **`ok: false`, the order is not open**: it already ran. Start another order, or ask Claude to set this one back to
  `open` with producedQty 0.
- **Nodes after a Set Context node see nothing**: Set Context replaces the whole context with what its transform
  returns. A later node that reads `$state.context.order` finds nothing when the last Set Context returned only
  `{ "plan": ... }`. Ask Claude to merge instead: `$merge([$state.context, { ... }])`.
