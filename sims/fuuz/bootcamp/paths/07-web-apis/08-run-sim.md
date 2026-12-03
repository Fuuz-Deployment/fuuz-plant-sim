---
title: Fetch the MES status
minutes: 2
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
check: webApi.simStatus
---
## Steps

1. Run `bootcampMesStatusFetch` with `{}`.
2. Look at the output: the simulator's `state`, whether it is `running`, and its uptime in seconds.
3. Open `http://localhost:7012/api/device` in a browser on the simulator PC. It is the same JSON, from your PC instead of
   from the gateway.
4. Click **Check my work**.

## You should see

**Passed**: "The MES simulator is Running (up 5231 s)."

## If it does not work

- `statusCode` 404: the path is wrong. It is `/api/device`, not `/device`.
- `error` about the device: the device is not on the gateway or not active (step 6).
