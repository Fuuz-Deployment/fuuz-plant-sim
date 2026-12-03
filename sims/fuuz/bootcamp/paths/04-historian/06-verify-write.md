---
title: Check the values arrive
minutes: 4
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/04-historian/06-verify-write.png
shot:
  show: simsHistorianLatest run with payload site DETROIT and tags SILO01.LevelFromFuuz; the output shows a value with source fuuz and a timestamp from the last minute.
  highlight: The source and ts fields.
check: historian.written
---
## Steps

1. Wait one minute.
2. Run `simsHistorianLatest` with:

   ```
   { "site": "DETROIT", "tags": ["SILO01.Level", "SILO01.LevelFromFuuz"] }
   ```

   Both tags show a recent value. `SILO01.LevelFromFuuz` has `source` = `fuuz`.
3. Optional: open the QuestDB console at `http://localhost:9124` and run
   `SELECT * FROM tag_history WHERE tag = 'SILO01.LevelFromFuuz' ORDER BY ts DESC LIMIT 20;`
4. Click **Check my work**. It counts the rows in the historian directly.

## You should see

**Passed**: "The historian holds 57 values of SILO01.LevelFromFuuz written by Fuuz."

## If it does not work

- No rows: open the flow log of `bootcampHistorianWriteback`. If the flow never runs, the subscription sends nothing:
  check it in Event Explorer. If it runs with an error, read the Write node's output.
- `value` is null in the log: the message shape differs. Look at one message in Event Explorer and adjust the
  Transform.
