---
title: "Lab B: the EDIFACT inbound flow"
minutes: 5
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
check: edi.edifactFlow
---
`Read EDI` picks the format from the file, and `The order`, `Order and lines`, the upsert and the acknowledgement
flow already handle both standards. Only the mapping differs.

## Steps

1. Open `bootcampEdiX12Inbound` and save a copy (or export and import it) as `bootcampEdiEdifactInbound`, type
   **System** (values in **Name it exactly**).
2. In the copy, set the **Data Mapping** node to `bootcampEdiOrdersToOrder`.
3. Save and Deploy.
4. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampEdiEdifactInbound` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampEdiEdifactInbound is deployed."

## Go further

In production, one inbound flow usually looks at the envelope (standard, sender, message type) and picks the
mapping, with a Switch node or a lookup of partner settings. Two flows keep this lab simple.
