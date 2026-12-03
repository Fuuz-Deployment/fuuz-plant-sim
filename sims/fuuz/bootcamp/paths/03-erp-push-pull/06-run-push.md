---
title: Post a confirmation
minutes: 3
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/03-erp-push-pull/06-run-push.png
shot:
  show: bootcampErpPushConfirmation run with payload order 1000003, operation 0010, yield 5; the Shape output shows ok true and a confirmation number.
  highlight: The run payload and the confirmation number.
check: erp.pushed
---
## Steps

1. Run `bootcampErpPushConfirmation` with this payload:

   ```
   { "order": "1000003", "operation": "0010", "yield": 5 }
   ```

2. Look at the **Shape** output: `ok` true, a `confirmation` number and a `counter`.
3. Run `bootcampErpPullOrders` again. The confirmed quantity of order 1000003 went up by 5.
4. Click **Check my work**.

## You should see

**Passed**: "SAP confirmation 00000012 (counter 1) on order 1000003."

## If it does not work

- `ok` false with an error about the order status: the order is not released. Use an order from your pull in step 4.
