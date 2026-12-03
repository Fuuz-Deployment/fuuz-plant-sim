---
title: Create the data mapping
minutes: 10
page: dataMappings
deepLink: /system/orchestration/dataMappings
routeConfirmed: true
screenshot: shots/06-data-mapping/03-create-mapping.png
shot:
  show: 'Data Mapper for bootcampPostingToProductionRecord with the input schema, the Constant "site: DETROIT", the Formula "quantity" and the output schema, every field linked.'
  highlight: 'The Constant "site: DETROIT" and the Formula "quantity".'
check: mapping.created
---
The Data Mapper is a visual editor: you draw links from the fields of the input schema to the fields of the output
schema, with helper nodes (Constant, Formula, Date, Lookup, For Each, Filter) in between where a value needs work.

## Steps

1. Click **Open Data Mappings**, then **New**. Use the values in **Name it exactly**.
2. Input schema (the decoded message: the MQTT topic and the parsed payload, only the fields the mapping reads):

   ```
   {"type":"object","required":["topic","message"],"properties":{"topic":{"type":"string"},"message":{"type":"object","properties":{"posting":{"type":"string"},"seq":{"type":"number"},"timestamp":{"type":"string","format":"date-time"},"context":{"type":"object","properties":{"WorkOrder":{"type":"string"},"PartNumber":{"type":"string"},"Quantity":{"type":"number"},"Station":{"type":"string"}}}}}}}
   ```

3. Output schema:

   ```
   {"type":"object","required":["site","workOrder","partNumber","quantity","station","postedAt"],"properties":{"site":{"type":"string"},"workOrder":{"type":"string"},"partNumber":{"type":"string"},"quantity":{"type":"number"},"station":{"type":"string"},"postedAt":{"type":"string","format":"date-time"},"posting":{"type":"string"}}}
   ```

4. Draw the mapping in the Data Mapper:
   - `message.context.WorkOrder` to `workOrder`, `message.context.PartNumber` to `partNumber`,
     `message.context.Station` to `station`, `message.timestamp` to `postedAt` and `message.posting` to `posting`.
   - A **Constant** node named `site: DETROIT` with the value `DETROIT`, linked to `site`. The message does not say
     which plant it came from; the mapping does.
   - A **Formula** node named `quantity` with the expression `number(q)`. Link `message.context.Quantity` to its
     variable `q` and its output to `quantity`.
   - Every link is green. A red link joins two fields of different types: check the schemas.
5. Save.
6. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data mapping | Name | `bootcampPostingToProductionRecord` |
| Data mapping | Module | `Bootcamp 301` |

## Why `number(q)`

Some publishers send numbers as text. The formula makes `quantity` a number either way, which the output schema
requires.

## You should see

**Passed**: "Data mapping bootcampPostingToProductionRecord exists."

## If it does not work

- A field you need is not on the input schema node: click **Select...** at the bottom of the node and pick it.
- The formula shows a variable `number` as well as `q`: leave it unlinked. Only `q` takes a value.
