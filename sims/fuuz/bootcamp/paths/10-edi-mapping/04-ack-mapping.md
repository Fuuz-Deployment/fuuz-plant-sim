---
title: "Map a stored order to its acknowledgement"
minutes: 10
page: dataMappings
deepLink: /system/orchestration/dataMappings
routeConfirmed: true
screenshot: shots/10-edi-mapping/04-ack-mapping.png
shot:
  show: Data Mapper for bootcampEdiOrderToAck with the stored order and now as the input, the two lookups, the three Date nodes and the constant, and the acknowledgement fields as the output.
  highlight: The Lookup "Acknowledgement type" and the Date node "control".
check: edi.ackMapping
---
The acknowledgement is built from what you stored, not from the file: the flow queries the order, so the same
mapping answers an X12 order with a 997 and an EDIFACT order with a CONTRL.

## Steps

1. In Data Mappings, **New**, with the values in **Name it exactly**.
2. Input schema, an order as the ack flow queries it and the time:

   ```
   {"type":"object","properties":{"order":{"type":"object","properties":{"id":{"type":"string"},"standard":{"type":"string"},"partnerId":{"type":"string"},"poNumber":{"type":"string"},"lineCount":{"type":"number"},"totalAmount":{"type":"number"},"senderId":{"type":"string"},"receiverId":{"type":"string"},"interchangeControl":{"type":"string"},"groupControl":{"type":"string"},"messageControl":{"type":"string"},"messageType":{"type":"string"}}},"now":{"type":"string"}}}
   ```

3. Output schema, every field as text:

   ```
   {"type":"object","properties":{"standard":{"type":"string"},"ackType":{"type":"string"},"from":{"type":"string"},"to":{"type":"string"},"date":{"type":"string"},"time":{"type":"string"},"control":{"type":"string"},"ackedInterchange":{"type":"string"},"ackedGroup":{"type":"string"},"ackedMessage":{"type":"string"},"ackedType":{"type":"string"},"functionalId":{"type":"string"},"status":{"type":"string"}}}
   ```

4. Draw the mapping:
   - `order.standard` to `standard`, and through a **Lookup** on a **Lookup Table** `Acknowledgement type`
     (`X12` = `997`, `EDIFACT` = `CONTRL`) to `ackType`.
   - The ack goes back the other way: `order.receiverId` to `from`, `order.senderId` to `to`.
   - The control numbers it acknowledges: `order.interchangeControl` to `ackedInterchange`, `order.groupControl` to
     `ackedGroup`, `order.messageControl` to `ackedMessage`, `order.messageType` to `ackedType`.
   - `order.messageType` through a **Lookup** on a **Lookup Table** `Functional group` (`850` = `PO`, `855` = `PR`,
     `856` = `SH`, `ORDERS:D:96A:UN` = `PO`) to `functionalId`.
   - `now` through three **Date** nodes, mode Format, custom formats `YYMMDD` to `date`, `HHmm` to `time`, and
     `DDDDHHmmss` (day of the year and the time, 9 digits) to `control`, the ack's own control number.
   - A **Constant** `A` (accepted) to `status`.
5. Add the test case in **Name it exactly**. Input and expected output:

   ```
   {"order":{"id":"x12_ACMEBUYER_4500012345","standard":"X12","partnerId":"ACMEBUYER","poNumber":"4500012345","lineCount":2,"totalAmount":6828,"senderId":"ACMEBUYER","receiverId":"ACMEDETROIT","interchangeControl":"000000905","groupControl":"905","messageControl":"0001","messageType":"850"},"now":"2026-12-03T14:06:00.000Z"}
   ```

   ```
   {"standard":"X12","ackType":"997","from":"ACMEDETROIT","to":"ACMEBUYER","date":"261203","time":"1406","control":"337140600","ackedInterchange":"000000905","ackedGroup":"905","ackedMessage":"0001","ackedType":"850","functionalId":"PO","status":"A"}
   ```

6. Run it, save and **Deploy**.
7. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data mapping | Name | `bootcampEdiOrderToAck` |
| Data mapping | Module | `Bootcamp 301` |
| Data mapping test case | Name | `acmeOrderAck` |

## You should see

**Passed**: "bootcampEdiOrderToAck is deployed with 1 test case(s)."
