---
title: Handle an SAP error
minutes: 3
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
check: erp.negative
---
Now push a confirmation SAP must refuse: an order that does not exist. Your flow should not crash. It should record
`ok: false` with SAP's message, so someone can act on it.

## Steps

1. Run `bootcampErpPushConfirmation` with:

   ```
   { "order": "9999999", "operation": "0010", "yield": 1 }
   ```

2. Look at the **Shape** output: `ok` false and `data.error` with SAP's code and message.
3. Click **Check my work**.

## You should see

**Passed**: "SAP refused it and your flow recorded why: ..."

## If it does not work

- The flow stops with an error and records nothing: an earlier node threw. The SAP flows answer errors as data and do
  not throw, so check your Transform for a typo.
