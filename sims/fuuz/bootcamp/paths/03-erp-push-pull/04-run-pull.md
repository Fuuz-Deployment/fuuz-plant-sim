---
title: Pull the orders
minutes: 3
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/03-erp-push-pull/04-run-pull.png
shot:
  show: bootcampErpPullOrders after a run; the Shape node output with count and the first five orders.
  highlight: The orders list in the output.
check: erp.pulled
---
## Steps

1. Run `bootcampErpPullOrders` with `{}`.
2. Look at the **Shape** output: `count` and up to five orders with order number, material and quantity.
3. Write down one order number with status REL, for example `1000003`. You use it in step 6.
4. Click **Check my work**.

## You should see

**Passed**: "Pulled 4 released orders (first: 1000003)." The count depends on the simulator's data.

## If it does not work

- `ok` is false and `error` says logon failed: the device's `Authorization` header is wrong.
- `count` is 0: no order of plant 1000 is released. Restart the simulator to reset its data.
