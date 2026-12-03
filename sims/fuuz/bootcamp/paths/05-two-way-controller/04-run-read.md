---
title: Read the line
minutes: 2
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
check: controller.read
---
## Steps

1. Run `bootcampPlcRead` with `{}`.
2. Look at the **Read tags** output. `speedSetpoint` is 240; `speed` is close to it while the line runs.
3. Click **Check my work**.

## You should see

**Passed**: "Line speed 239.4 of 240 bpm, state 3, alarm 0."

## If it does not work

- `error` says the tag does not exist: tag names are case sensitive. Copy them from step 2.
- Values are null but there is no error: the answer has another shape. Look at the raw `$r` in the output.
