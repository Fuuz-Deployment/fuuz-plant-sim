---
title: Watch the filler print by itself
minutes: 5
page: eventExplorer
deepLink: /system/internetOfThings/eventExplorer
routeConfirmed: false
screenshot: shots/01-print-a-label/09-watch-it-print.png
shot:
  show: Event Explorer on sims.simsFoodPlantOpcua.Filler_ProdProcessedCount with count values arriving; the printer simulator tab beside it with several case labels.
  highlight: The subscription picker and the newest count value.
check: labels.signalPrinted
---
The filler counts bottles all the time while the food plant runs. Every 12 bottles, the flow prints a case label.
You do nothing here except watch.

## Steps

1. Click **Open Event Explorer** and pick the subscription `sims.simsFoodPlantOpcua.Filler_ProdProcessedCount`. The
   count goes up every few seconds.
2. Watch the printer simulator tab. A new milk case label appears every 12 bottles.
3. In Label Designs, the **History** tab shows rows with source **signal**.
4. Click **Check my work**.

## You should see

**Passed**: "The filler printed a case label at ..."

## If it does not work

- The count does not move: the filler is stopped. Open the food plant simulator (`http://localhost:7011`) and make
  sure the plant runs.
- Counts arrive but no label: check `labelsSignalFoodPlantOpcua` is active (step 8) and look at its flow log.
- **did not print**: same causes as step 7.
