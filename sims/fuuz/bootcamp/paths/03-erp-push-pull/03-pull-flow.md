---
title: Build the pull flow
minutes: 10
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/03-erp-push-pull/03-pull-flow.png
shot:
  show: Flow designer for bootcampErpPullOrders with Request, Execute Flow "Order list", Transform "Shape", Execute Flow "Record" and Response.
  highlight: The Execute Flow node set to simsSapS4OrderList with its payload.
check: erp.pullFlow
---
Reuse beats rewriting. `simsSapS4OrderList` already knows how to call SAP and turn the OData answer into plain rows.
Your flow calls it with **Execute Flow**, keeps what it needs and records it.

## Steps

1. Click **Open Data Flows**, then **New**. Use the values in **Name it exactly** for `bootcampErpPullOrders`.
2. Add and connect: **Request** → **Execute Flow** → **Transform** → **Execute Flow** → **Response**.
3. First Execute Flow, name `Order list`: flow `simsSapS4OrderList`, payload:

   ```
   { "plant": "1000", "status": "REL" }
   ```

4. Transform, name `Shape`:

   ```
   (
     $d := $exists(data) ? data : $;
     {
       "course": "erp", "kind": "erpPull", "ok": $d.ok = true,
       "data": { "count": $d.count, "orders": [$d.orders[[0..4]].{ "order": order, "material": material, "quantity": quantity, "unit": unit, "finish": finish }], "error": $d.error }
     }
   )
   ```

5. Second Execute Flow, name `Record`: flow `bootcampRecord`, payload `$`.
6. Save, then Deploy.
7. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampErpPullOrders` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## Why `$exists(data) ? data : $`

The SAP flows answer `{ data: { ok, count, orders } }`. Depending on how Execute Flow passes the answer on, your next
node sees either that object or its `data`. The first line handles both.

## You should see

**Passed**: "bootcampErpPullOrders is deployed."
