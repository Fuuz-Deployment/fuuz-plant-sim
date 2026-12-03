---
title: Find the OEE inputs in the MES
minutes: 4
check: oee.explored
---
Before you build anything, look at the data. You need to know the node ids, their units and roughly what values to
expect.

## Steps

1. Open the MES simulator at `http://localhost:7012` and go to its **Tags** page.
2. Filter on `MIX01`. Find these nodes under `MES/WorkCenters/WC-MIX01/`:

   | Node id | Unit | Example |
   |---|---|---|
   | `ns=1;s=MES/WorkCenters/WC-MIX01/Availability` | percent | 87.5 |
   | `ns=1;s=MES/WorkCenters/WC-MIX01/Performance` | percent | 92.1 |
   | `ns=1;s=MES/WorkCenters/WC-MIX01/Quality` | percent | 98.0 |
   | `ns=1;s=MES/WorkCenters/WC-MIX01/OEE` | percent | 79.0 |

3. Note the unit: all four are percentages, rounded to one decimal.
4. Click **Check my work**, then check **Mark as done**.

## You should see

The four values change slowly as the shift goes on. `RunTime` and `DownTime` (seconds) sit beside them; you do not
need them for this course.

## If it does not work

- No `WC-MIX01`: the MES runs another preset. Restart it with its default preset.
