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

The counter only goes up (until the PLC resets it). The flow stores the counter the order started at, and the
order's production is the current counter minus that start.

Plant floor messages do not arrive one by one in order. The gateway buffers values and sends them in bursts: several
runs of the flow at the same moment, with counters out of order (58855, then 58854, then 58853). A flow that adds up
deltas counts some values twice, and a late run can write an older count last: an order with a target of 30 ends at
32, or completes showing 3 of 5. So the flow:

- derives `producedQty` from the counter (`counter - startCounter`) instead of adding to it, so a value seen twice
  changes nothing;
- skips a counter that is not higher than `lastCounter`: an older value that arrived late;
- treats a drop of more than 1000 as a PLC reset.

## Steps

1. Ask Claude:

   ```
   Build an Integration data flow named bootcampFloorCount in the module Bootcamp 301, triggered by the device subscription sims.simsFoodPlantOpcua.Filler_ProdProcessedCount (gateway plant-sim-gateway, device simsFoodPlantOpcua). Show me the plan and every transform first.

   On each value:
   - The counter is the message's value, a string such as "58299"; it may also arrive as value.value or value.tagValue. Make it a number.
   - Read the BootcampOrderTracker row with status "running" (id, targetQty, producedQty, startCounter, lastCounter). If there is none, stop.
   - Messages arrive in bursts, in parallel and out of order, so derive the count instead of adding to it:
     - first value of the order (lastCounter null): startCounter = counter, producedQty 0;
     - counter more than 1000 below lastCounter (a PLC reset): startCounter = counter - producedQty;
     - counter not above lastCounter otherwise: an old value that arrived late, stop;
     - else producedQty = counter - startCounter.
   - Update the row: startCounter, lastCounter = counter, producedQty, and status "complete" when producedQty reaches targetQty.
   - When the counter moved on, create a BootcampProductionCount row (orderId, delta = counter - lastCounter, counter, source "Filler_ProdProcessedCount", countedAt now) in the same mutation.
   - Only when this value completed the order: Execute Flow bootcampRecord with { "course": "floor", "kind": "orderComplete", "ok": true, "data": { "order", "produced", "target" } }.
     Do not record every count: the counter changes several times a minute.

   Each Set Context node replaces the context, so merge into it ($merge([$state.context, {...}])). Do not use a Mutex Lock node.
   Validate, save, deploy and switch the flow active.
   ```

2. Read the plan. Check that it derives producedQty from the counter, skips late values, and records only on
   completion.
3. Watch it count. Ask Claude every minute or so:

   ```
   Show the running BootcampOrderTracker row (producedQty of targetQty) and its last five BootcampProductionCount rows.
   ```

4. Click **Check my work**.

## What Claude should build

Device Subscription → Set Context (counter) → Query (running order) → Set Context (start, produced, new status)
→ If (an order is running and the value is new) → Mutate (tracker update, count create) → If (just completed) →
Execute Flow (`bootcampRecord`). What it records when the order completes:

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
- **The flow runs but never writes**: a Set Context node returned only its own keys, and the next node lost the
  counter. Ask Claude to merge into the context.
- **producedQty overshoots the target, or ends below it**: the flow adds deltas, and parallel runs count the same
  values twice or write an older count last. Ask Claude to derive producedQty from `counter - startCounter` and to
  skip counters that are not above `lastCounter`.
- **With a Mutex Lock, nothing counts at all**: a Mutex Lock in a deployed Integration flow has been seen to let no
  message through, while the same flow ran fine from a Source node in the designer. Remove the lock and rely on the
  derived count.
- **producedQty jumps by thousands on the first value**: lastCounter was 0, not null, so the whole counter counted.
  Start the order again (step 4) and ask Claude to treat a null lastCounter as the baseline.
