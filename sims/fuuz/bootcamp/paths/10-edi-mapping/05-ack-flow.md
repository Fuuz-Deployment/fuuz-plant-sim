---
title: Build the acknowledgement flow
minutes: 12
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/10-edi-mapping/05-ack-flow.png
shot:
  show: Flow designer for bootcampEdiAck (System) with Request, Set Context, Query "Order", Transform "Ack input", the Data Mapping node, Transform "Write the acknowledgement", Merge Context, Mutate "Save the ack" and Response.
  highlight: The Query node and the Data Mapping node.
check: edi.ackFlow
---
Input `{ "orderId": "..." }`. The flow reads the order, maps it, writes the acknowledgement text and saves it on the
order.

## Steps

1. Create the flow `bootcampEdiAck` with type **System** (values in **Name it exactly**).
2. **Request**.
3. **Set Context**, name `Keep the input`: `{ "input": $ }`.
4. **Query**, name `Order`. Query:

   ```
   query EdiOrder($id: String!) {
     bootcampEdiOrder(where: { id: { _eq: $id } }, first: 1) {
       edges { node { id standard partnerId poNumber lineCount totalAmount senderId receiverId
         interchangeControl groupControl messageControl messageType } }
     }
   }
   ```

   Variables: `{ "id": orderId }`.
5. **Transform**, name `Ack input`:

   ```
   (
     $d := $exists(data) ? data : $;
     $o := $d.bootcampEdiOrder.edges[0].node;
     $exists($o) ? { "order": $o, "now": $now() } : $error("There is no BootcampEdiOrder " & $state.context.input.orderId & ".")
   )
   ```

6. **Data Mapping** node with the mapping `bootcampEdiOrderToAck`.
7. **Transform**, name `Write the acknowledgement`. The Data Mapper writes fields; turning them into EDI text is
   string work, so it is a transform (provided):

   ```
   (
     $a := $exists(output) ? output : $;
     $pad := function($s, $n) { $substring($s & "               ", 0, $n) };
     $c9 := $substring("000000000" & $a.control, -9);
     $n := $string($number($a.control));
     $a.standard = "X12" ? (
       $segs := [
         "ISA*00*" & $pad("", 10) & "*00*" & $pad("", 10) & "*ZZ*" & $pad($a.from, 15) & "*ZZ*" & $pad($a.to, 15) & "*" & $a.date & "*" & $a.time & "*U*00401*" & $c9 & "*0*T*>",
         "GS*FA*" & $a.from & "*" & $a.to & "*20" & $a.date & "*" & $a.time & "*" & $n & "*X*004010",
         "ST*997*0001",
         "AK1*" & $a.functionalId & "*" & $a.ackedGroup,
         "AK2*" & $a.ackedType & "*" & $a.ackedMessage,
         "AK5*" & $a.status,
         "AK9*" & $a.status & "*1*1*1",
         "SE*6*0001",
         "GE*1*" & $n,
         "IEA*1*" & $c9];
       { "standard": "X12", "type": $a.ackType, "control": $c9, "ack": $join($segs, "~" & "\n") & "~" }
     ) : (
       $action := $a.status = "A" ? "7" : "4";
       $segs := [
         "UNB+UNOC:3+" & $a.from & ":ZZ+" & $a.to & ":ZZ+" & $a.date & ":" & $a.time & "+" & $c9,
         "UNH+1+CONTRL:D:3:UN",
         "UCI+" & $a.ackedInterchange & "+" & $a.to & ":ZZ+" & $a.from & ":ZZ+" & $action,
         "UCM+" & $a.ackedMessage & "+" & $a.ackedType & "+" & $action,
         "UNT+4+1",
         "UNZ+1+" & $c9];
       { "standard": "EDIFACT", "type": $a.ackType, "control": $c9, "ack": "UNA:+.? '" & "\n" & $join($segs, "'" & "\n") & "'" }
     )
   )
   ```

8. **Merge Context**, name `Keep the ack`: `{ "ack": $ }`.
9. **Mutate**, name `Save the ack`. Mutation:

   ```
   mutation SaveAck($p: [BootcampEdiOrderUpdatePayloadInput!]!) {
     updateBootcampEdiOrder(payload: $p) { id status }
   }
   ```

   Variables:

   ```
   { "p": [{ "where": { "id": $state.context.input.orderId },
     "update": { "ack": $state.context.ack.ack, "ackSentAt": $now(), "status": "Acknowledged" } }] }
   ```

10. **Response**: `$state.context.ack`.
11. Save and Deploy.
12. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampEdiAck` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampEdiAck is deployed."

## About the acknowledgements

The 997 here acknowledges one accepted transaction set (`AK5*A`, `AK9*A*1*1*1`). The CONTRL is simplified: it
acknowledges the interchange and the message with action `7` (acknowledged). A real implementation reports errors
per segment and element (`AK3`/`AK4`, `UCS`/`UCD`) when it rejects a file.
