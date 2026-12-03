---
title: "Lab A: build the inbound flow"
minutes: 12
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/12-edi-mapping/06-x12-flow.png
shot:
  show: Flow designer for bootcampEdiX12Inbound (System) with Request, EDI Translation "Read EDI", Set Context "Keep the interchange", Transform "The order", the Data Mapping node, Transform "Order and lines", Merge Context, Mutate "Save", Execute Flow "Acknowledge" and Response.
  highlight: The EDI Translation node "Read EDI" and the Data Mapping node.
check: edi.x12Flow
---
Input `{ "file": "<the EDI text>" }`. This is the ETL: extract (read), transform (map, shape), load (upsert), then
answer.

## Steps

1. Create the flow `bootcampEdiX12Inbound` with type **System** (values in **Name it exactly**).
2. **Request**.
3. **EDI Translation**, name `Read EDI`:
   - Action: **Read**.
   - Format, an expression that looks at the file, so the same node reads both standards:

     ```
     $substring($trim(file), 0, 3) = "ISA" ? "x12" : "edifact"
     ```

   - File Name: `"inbound.edi"`. File Contents: `file`.
   - Leave the read options as they are.
4. **Set Context**, name `Keep the interchange`: `{ "edi": $[0] }`. The envelope (partner ids, control numbers) is
   not in the mapping's output, and the next steps need it.
5. **Transform**, name `The order`. It stops the flow when the file did not read cleanly and passes the one
   transaction on to the mapping:

   ```
   (
     /* the interchange the Read action returned: one per file */
     $i := $[0];
     $i.Result.Status != "success" ? $error("The EDI file did not read cleanly: " & $string($i.Result.Details)) :
     $count($i.Groups.Transactions) != 1 ? $error("This course takes one transaction per file (one ST or UNH).") :
     $i.Groups[0].Transactions[0]
   )
   ```

6. **Data Mapping** node with the mapping `bootcampEdiX12850ToOrder`.
7. **Transform**, name `Order and lines`. It turns the rows into one order and its lines and adds the envelope. The
   order id is `<standard>_<partner>_<PO number>`, so the same PO sent twice is the same order:

   ```
   (
     $rows := $type($) = "array" ? $ : $exists(output) ? output : [$];
     $e := $state.context.edi;
     $x12 := $exists($e.ISA);
     $t := $e.Groups[0].Transactions[0];
     $standard := $x12 ? "X12" : "EDIFACT";
     $from := $trim($x12 ? $e.ISA.InterchangeSenderID_6 : $e.UNB.INTERCHANGESENDER_2.InterchangeSenderIdentification_1);
     $to := $trim($x12 ? $e.ISA.InterchangeReceiverID_8 : $e.UNB.INTERCHANGERECIPIENT_3.InterchangeRecipientIdentification_1);
     $m := $t.UNH.MessageIdentifier_02;
     $id := $lowercase($standard) & "_" & $from & "_" & $rows[0].poNumber;
     $lines := $rows.{ "id": $id & "_" & $string(lineNo), "orderId": $id, "lineNo": lineNo, "partNumber": partNumber,
       "description": description, "quantity": quantity, "uom": uom, "unitPrice": unitPrice, "amount": $round(quantity * unitPrice, 2) };
     { "order": { "id": $id, "standard": $standard, "partnerId": $from, "poNumber": $rows[0].poNumber,
         "orderDate": $rows[0].orderDate, "requestedDate": $rows[0].requestedDate, "shipTo": $rows[0].shipTo,
         "lineCount": $count($lines), "totalAmount": $round($sum($lines.amount), 2), "senderId": $from, "receiverId": $to,
         "interchangeControl": $x12 ? $e.ISA.InterchangeControlNumber_13 : $e.UNB.InterchangeControlReference_5,
         "groupControl": $x12 ? $e.Groups[0].GS.GroupControlNumber_6 : "",
         "messageControl": $x12 ? $t.ST.TransactionSetControlNumber_02 : $t.UNH.MessageReferenceNumber_01,
         "messageType": $x12 ? $t.ST.TransactionSetIdentifierCode_01 :
           $join([$m.MessageType_01, $m.MessageVersionNumber_02, $m.MessageReleaseNumber_03, $m.ControllingAgencyCoded_04], ":"),
         "status": "Received", "receivedAt": $now() },
       "lines": [$lines] }
   )
   ```

8. **Merge Context**, name `Keep the order`: `{ "saved": $ }`.
9. **Mutate**, name `Save`. Upsert creates the order and its lines the first time and updates them when the partner
   sends the file again:

   ```
   mutation SaveEdiOrder($o: [BootcampEdiOrderUpsertPayloadInput!]!, $l: [BootcampEdiOrderLineUpsertPayloadInput!]!) {
     upsertBootcampEdiOrder(payload: $o) { id }
     upsertBootcampEdiOrderLine(payload: $l) { id }
   }
   ```

   Variables:

   ```
   (
     $s := $state.context.saved;
     $noId := function($r) { $sift($r, function($v, $k) { $k != "id" }) };
     { "o": [{ "where": { "id": $s.order.id }, "create": $s.order, "update": $noId($s.order) }],
       "l": [$s.lines.{ "where": { "id": id }, "create": $, "update": $noId($) }] }
   )
   ```

10. **Execute Flow**, name `Acknowledge`: flow `bootcampEdiAck`, payload `{ "orderId": $state.context.saved.order.id }`.
11. **Response**:

    ```
    (
      $a := $exists(ack) ? $ : data;
      $o := $state.context.saved.order;
      { "orderId": $o.id, "lines": $o.lineCount, "total": $o.totalAmount, "ackType": $a.type, "ack": $a.ack }
    )
    ```

12. Save and Deploy.
13. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampEdiX12Inbound` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampEdiX12Inbound is deployed."
