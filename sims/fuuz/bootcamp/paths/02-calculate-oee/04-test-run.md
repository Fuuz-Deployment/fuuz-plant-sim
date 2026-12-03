---
title: Run it once
minutes: 4
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/02-calculate-oee/04-test-run.png
shot:
  show: Flow designer of bootcampOeeCalculator after a run, with the Transform node's output showing availability, performance, quality, oee and mesOee.
  highlight: The run button and the output panel of the Transform node.
check: oee.firstResult
---
Run the flow by hand and read each node's output. This is how you debug any flow.

## Steps

1. Open `bootcampOeeCalculator` in the designer.
2. Run it with an empty payload `{}`: drag a **Source** node (Toolbox, **Debugging**) onto the canvas, connect its
   output to the input of the node after **Request** (here **Read and calculate**), and click the play button above
   it. Its payload is `{}` unless you set one. The **Console** on the right lists every node's input and output.
   You do not need to save the Source node; it only runs in the designer.
3. In the Console, expand the output of **Read and calculate**. `data.oee` is a ratio near `0.8`, and `data.mesOee`
   a percentage near `80`.
4. Expand the output of **Record**. It is `{ "ok": true, "id": "..." }` from `bootcampRecord`.
5. Click **Check my work**.

## You should see

**Passed**: "OEE 79.0 % (A 87.5, P 92.1, Q 98.0)." Your numbers differ; they change with the shift.

## If it does not work

- `data.error` says the device is not connected: the MES simulator is stopped or `simsMesOpcua` is not on the
  gateway. Run the prerequisites check again.
- `data.oee` is `null`: the node ids are wrong. Copy them from step 2 again; they are case sensitive.
- **data.oee is not a ratio**: you multiplied percentages. Divide each by 100 first.
