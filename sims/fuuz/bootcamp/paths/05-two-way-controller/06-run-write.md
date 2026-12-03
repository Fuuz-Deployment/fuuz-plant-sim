---
title: Speed up the line
minutes: 4
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/05-two-way-controller/06-run-write.png
shot:
  show: bootcampPlcWriteSetpoint run with payload speed 300; the Transform output shows requested 300 and readBack 300. The simulator's Tags page beside it shows Line.SpeedSP 300.
  highlight: requested and readBack in the output.
check: controller.wrote
---
## Steps

1. Run `bootcampPlcWriteSetpoint` with `{ "speed": 300 }`.
2. Look at the output: `requested` 300 and `readBack` 300.
3. In the simulator (`http://localhost:7031`, Tags), `Line.SpeedSP` shows 300 and `Line.Speed` climbs to it.
4. Try a bad value: run with `{ "speed": 900 }`. The flow answers `Refuse` and writes nothing.
5. Click **Check my work**.

## You should see

**Passed**: "Wrote 300 bpm; the PLC reads back 300."

## If it does not work

- `error` says the tag is read only: the driver needs write access. Check the device configuration allows writes.
- `readBack` differs from `requested`: the PLC limited the value. The simulator clamps `Line.SpeedSP` to 0 to 400.
