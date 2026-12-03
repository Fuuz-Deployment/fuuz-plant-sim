---
title: Create the data mapping
minutes: 10
page: dataMappings
deepLink: /system/orchestration/dataMappings
routeConfirmed: false
screenshot: shots/06-data-mapping/03-create-mapping.png
shot:
  show: Data mapping editor for bootcampPostingToProductionRecord with the input schema, the output schema and the mapping expression.
  highlight: The mapping expression.
check: mapping.created
---
## Steps

1. Click **Open Data Mappings**, then **New**. Use the values in **Name it exactly**.
2. Input schema (the decoded message: the MQTT topic and the parsed payload):

   ```
   { "type": "object", "required": ["topic", "message"], "properties": {
     "topic": { "type": "string" },
     "message": { "type": "object", "properties": {
       "posting": { "type": "string" }, "seq": { "type": "number" }, "timestamp": { "type": "string" },
       "context": { "type": "object" } } } } }
   ```

3. Output schema:

   ```
   { "type": "object", "required": ["site", "workOrder", "partNumber", "quantity", "station", "postedAt"], "properties": {
     "site": { "type": "string" }, "workOrder": { "type": "string" }, "partNumber": { "type": "string" },
     "quantity": { "type": "number" }, "station": { "type": "string" }, "postedAt": { "type": "string", "format": "date-time" },
     "posting": { "type": "string" } } }
   ```

4. Mapping expression:

   ```
   {
     "site": "DETROIT",
     "workOrder": message.context.WorkOrder,
     "partNumber": message.context.PartNumber,
     "quantity": $number(message.context.Quantity),
     "station": message.context.Station,
     "postedAt": message.timestamp,
     "posting": message.posting & " #" & $string(message.seq)
   }
   ```

5. Save.
6. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data mapping | Name | `bootcampPostingToProductionRecord` |
| Data mapping | Module | `Bootcamp 301` |

## Why `$number(...)`

Some publishers send numbers as text. `$number` makes the output a number either way, which the output schema
requires.

## You should see

**Passed**: "Data mapping bootcampPostingToProductionRecord exists."
