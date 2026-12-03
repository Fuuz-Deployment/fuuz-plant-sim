---
title: Ask questions across ERP and plant floor
minutes: 6
check: floor.asked
---
The tracker now joins what SAP planned with what the floor made. That is what makes it worth asking about.

## Steps

1. Ask Claude each of these:

   ```
   Which BootcampOrderTracker orders are due (sapFinish) in the next 7 days and still open or running? How many units are missing for each?
   ```

   ```
   From BootcampProductionCount, what was the filler's rate in units per minute while my last order ran, and how long would the next open order take at that rate?
   ```

   ```
   Are there orders with status confirmFailed? For each, give SAP's error and what to do about it.
   ```

2. Ask one question of your own that needs both sides, ERP and floor.
3. Check **Mark as done**.

## You should see

Answers that quote rows from both models, and a rate worked out from the count log.
