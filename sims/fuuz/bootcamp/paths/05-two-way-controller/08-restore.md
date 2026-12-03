---
title: Put the line back to normal
minutes: 2
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
check: controller.restored
---
Leave equipment the way you found it.

## Steps

1. Run `bootcampPlcWriteSetpoint` with `{ "speed": 240 }`.
2. Click **Check my work**.

## You should see

**Passed**: "The line runs at its normal set point, 240 bpm."
