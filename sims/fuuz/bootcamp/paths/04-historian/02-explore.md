---
title: Look at the tag catalog
minutes: 5
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/04-historian/02-explore.png
shot:
  show: simsHistorianLatest run with payload site DETROIT; the output lists the latest values per tag, SILO01.Level among them.
  highlight: The SILO01.Level row in the output.
check: historian.explored
---
Find out what the historian holds before you query it.

## Steps

1. Click **Open Data Flows**. Open `simsHistorianTags` and run it with:

   ```
   { "site": "BARDSTOWN" }
   ```

   You get the distillery's tags with their units and alarm limits.
2. Open `simsHistorianLatest` and run it with:

   ```
   { "site": "DETROIT" }
   ```

   You get the newest value of every Detroit tag. Find `SILO01.Level` (percent).
3. Click **Check my work**, then check **Mark as done**.

## You should see

Tags such as `RCV01.MilkTemp`, `SILO01.Level`, `HTST01.HoldTubeTemp` with recent timestamps.
