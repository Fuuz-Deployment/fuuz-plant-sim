---
title: Prove nothing was lost
minutes: 4
check: cord.noLoss
---
Now the moment of truth. The check takes every tick whose MES time falls inside your cut, sorts them, and looks for
gaps over three seconds. It also counts how many of them arrived after you restored the link: those are the ones the
gateway stored and forwarded.

## Steps

1. Wait two minutes after the gateway came back online, so the buffer drains.
2. Click **Check my work**.

## You should see

**Passed**: "184 values from the 184 s cut, no gap over 3 s; 171 arrived after you restored the link."

## If it does not work

- **Values were lost**: store and forward was off, or the subscription was changed during the cut. Fix the
  subscription (step 3) and repeat steps 6 to 8.
- **none arrived late**: every value arrived on time, so the gateway was never cut off. Check that the netctl answer
  said `"state":"down"` and the gateway showed offline.
- **No value from inside the cut**: the recorder was off, or the gateway lost the plant network too.
