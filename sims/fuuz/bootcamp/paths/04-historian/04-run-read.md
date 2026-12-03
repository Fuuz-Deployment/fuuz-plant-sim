---
title: Read the trend
minutes: 3
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
check: historian.read
---
## Steps

1. Run `bootcampHistorianTrend` with `{}`.
2. Look at the **Summarize** output: the number of points in the last hour and the lowest and highest level.
3. Try a longer window with an hourly average: change the History payload to
   `{ "tag": "SILO01.Level", "site": "DETROIT", "from": "-24h", "interval": "1h" }` and run again. Then change it back.
4. Click **Check my work**.

## You should see

**Passed**: "Read 360 points of SILO01.Level (41.2 to 63.8)." Your numbers differ.

## If it does not work

- `count` is 0: the historian has no recent data. Its writer fills the last four days when it starts; restart it.
