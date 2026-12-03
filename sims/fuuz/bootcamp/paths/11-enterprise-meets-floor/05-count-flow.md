---
title: Count production from the plant floor (event driven)
minutes: 15
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
check: floor.countFlow
---
Now the plant floor talks. The Food Plant package subscribes to the filler's counter,
`sims.simsFoodPlantOpcua.Filler_ProdProcessedCount`. An **Integration** flow starts on every new value: nobody calls
it, the event does.

The counter only goes up (until the PLC resets it). What the order needs is the **difference** since the last value,
so the flow keeps the last counter on the order row.

## Steps

1. Ask Claude:

   ```
   Build an Integration data flow named bootcampFloorCount in the module Bootcamp 301, triggered by the device subscription sims.simsFoodPlantOpcua.Filler_ProdProcessedCount (gateway plant-sim-gateway, device simsFoodPlantOpcua). Show me the plan and every transform first.

   On each value:
   - The counter is the message's value; it may arrive as value, value.value or value.tagValue. Make it a number.
   - Read the BootcampOrderTracker row with status "running". If there is none, stop.
   - delta = counter - lastCounter. When lastCounter is null, or the counter went down (a reset), delta is 0: only store the counter.
   - Update the row: lastCounter = counter, producedQty = producedQty + delta, and status "complete" when producedQty reaches targetQty.
   - When delta > 0, create a BootcampProductionCount row (orderId, delta, counter, source "Filler_ProdProcessedCount", countedAt now).
   - Only when the order just became complete: Execute Flow bootcampRecord with { "course": "floor", "kind": "orderComplete", "ok": true, "data": { "order", "produced", "target" } }.
     Do not record every count: the counter changes several times a minute.

   Validate, save, deploy and switch the flow active.
   ```

2. Read the plan. Check that it records only on completion.
3. Watch it count. Ask Claude every minute or so:

   ```
   Show the running BootcampOrderTracker row (producedQty of targetQty) and its last five BootcampProductionCount rows.
   ```

4. Click **Check my work**.

## What Claude should build

Device Subscription → Transform → Query (running order) → Transform (delta, new status) → Mutate (tracker update,
count create) → If (just completed) → Execute Flow (`bootcampRecord`). What it records when the order completes:

```
{ "course": "floor", "kind": "orderComplete", "ok": true, "data": { "order": "1000003", "produced": 31, "target": 30 } }
```

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampFloorCount` |
| Data flow | Type | `Integration` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampFloorCount is deployed and active." `producedQty` climbs while the filler runs.

## If it does not work

- **producedQty stays 0**: open the flow's log. No runs: watch the subscription in **Event Explorer**; the filler may
  be stopped (start it in the Food Plant simulator, `http://localhost:7011`). Runs, but delta is always 0: the
  counter is read from the wrong place in the message. Ask Claude to log the raw message.
- **producedQty jumps by thousands on the first value**: lastCounter was 0, not null, so the whole counter counted.
  Start the order again (step 4) and ask Claude to treat a null lastCounter as the baseline.
