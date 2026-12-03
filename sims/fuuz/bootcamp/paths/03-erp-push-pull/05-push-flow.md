---
title: Build the push flow
minutes: 10
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/03-erp-push-pull/05-push-flow.png
shot:
  show: Flow designer for bootcampErpPushConfirmation with Request, Execute Flow "Confirm", Transform "Shape", Execute Flow "Record" and Response.
  highlight: The Confirm node's payload transform.
check: erp.pushFlow
---
A production confirmation tells SAP how much of an operation is done. `simsSapS4Confirm` posts it with the CSRF
token SAP requires and turns SAP's answer into `{ ok, confirmation, counter }` or `{ ok: false, error }`.

Your flow takes the order, the operation and the yield as input. It must record the result **whether SAP accepts
it or not**: a failed push that nobody hears about is how plants lose production.

## Steps

1. Create the System flow `bootcampErpPushConfirmation` (values in **Name it exactly**).
2. Add and connect: **Request** → **Execute Flow** → **Transform** → **Execute Flow** → **Response**.
3. First Execute Flow, name `Confirm`: flow `simsSapS4Confirm`, payload:

   ```
   { "order": $string(order), "operation": $exists(operation) ? $string(operation) : "0010", "yield": $number(yield) }
   ```

4. Transform, name `Shape`:

   ```
   (
     $d := $exists(data) ? data : $;
     { "course": "erp", "kind": "erpPush", "ok": $d.ok = true, "data": $d }
   )
   ```

5. Second Execute Flow, name `Record`: flow `bootcampRecord`, payload `$`.
6. Save, then Deploy.
7. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampErpPushConfirmation` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampErpPushConfirmation is deployed."
