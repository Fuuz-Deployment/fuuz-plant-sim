---
title: Watch the loop close
minutes: 10
check: floor.confirmed
---
Everything is in place. The filler counts, the order completes, and SAP gets the confirmation without anyone
clicking.

## Steps

1. If the order from step 4 is still running, wait. Otherwise start the next one:

   ```
   Run bootcampFloorOrderStart for the next open order in BootcampOrderTracker, with a target of 30.
   ```

2. When it reaches its target, ask Claude:

   ```
   Show the BootcampOrderTracker row of that order (status, producedQty, targetQty, confirmation, confirmedAt), and the last bootcampFloorAutoConfirm evidence in BootcampEvidence.
   ```

3. Check it in SAP: run `bootcampFloorOrderPull` again, or ask Claude to run `simsSapS4OrderList`. The order's
   confirmed quantity went up by the yield.
4. Click **Check my work**.

## You should see

**Passed**: "SAP confirmation 00000014 for order 1000003 (yield 31), posted when the floor finished it."
The status went `running` → `complete` → `confirmed` within seconds of the last count.

## If it does not work

- **Status stays `complete`**: `bootcampFloorAutoConfirm` did not run. See step 6.
- **Status is `confirmFailed`**: read `confirmError`. If SAP says the order is not released, pull again (step 3) and
  start an order that is still REL.
