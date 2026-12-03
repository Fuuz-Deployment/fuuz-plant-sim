---
title: Run the sample suite
minutes: 4
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/03-erp-push-pull/02-run-suite.png
shot:
  show: Flow designer of simsSapS4SampleSuite after a run, the Response output showing passed 14, failed 0.
  highlight: The passed and failed counts in the output.
check: erp.suite
---
The package ships 14 sample cases: 7 that should succeed and 7 that should fail with a specific SAP error. The suite
runs them all. If it passes, the device, the logon and the simulator are fine, and any later problem is in your
own flow.

## Steps

1. Click **Open Data Flows**. Open `simsSapS4SampleSuite`.
2. Run it with an empty payload `{}` from a **Source** node, as in Calculate OEE.
3. Read the Response output in the Console: `passed` 14, `failed` 0.
4. Look at one positive case (`P01`, the order list) and one negative case (`N01`) in `results`. Note how an SAP
   error looks: `{ ok: false, status, error: { code, message } }`.
5. Click **Check my work**, then check **Mark as done**.

## You should see

`passed: 14, failed: 0, total: 14`.

## If it does not work

- Cases fail after you ran the suite several times: P05 to P07 post data, so the stock and the confirmations move.
  Restart the S/4HANA simulator (it resets its data) and run the suite again.
