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

**Passed**: "SAP confirmation 0000000014 for order 1000003 (yield 31), posted when the floor finished it."
The status went `running` → `complete` → `confirmed` within seconds of the last count.

## If it does not work

- **Status stays `complete`**: `bootcampFloorAutoConfirm` did not run. See step 6.
- **Status is `confirmFailed`**: read `confirmError`. If SAP says the order is not released, or "System status TECO
  is active", SAP no longer takes confirmations for it. Check that the pull skips TECO orders (step 3), pull again and
  start an order that is only REL.
- **producedQty on the row is one or two below the yield**: a late count update landed after the order completed.
  SAP got the right yield from the completing change. Ask Claude to have `bootcampFloorAutoConfirm` write the yield
  back to producedQty (step 6).
