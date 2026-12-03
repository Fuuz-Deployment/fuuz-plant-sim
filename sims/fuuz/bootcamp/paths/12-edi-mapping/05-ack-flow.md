---
title: Build the acknowledgement flow
minutes: 12
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/12-edi-mapping/05-ack-flow.png
shot:
  show: Flow designer for bootcampEdiAck (System) with Request, Set Context, Query "Order", Transform "Ack input", the Data Mapping node, Transform "Ack document", Merge Context "Keep the ack details", EDI Translation "Write EDI", Merge Context "Keep the ack", Mutate "Save the ack" and Response.
  highlight: The Data Mapping node and the EDI Translation node "Write EDI".
check: edi.ackFlow
---
Input `{ "orderId": "..." }`. The flow reads the order, maps it, has the EDI Translation node write the
acknowledgement and saves it on the order.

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
7. **Transform**, name `Ack document`. The Write action takes the acknowledgement in the same JSON model the Read
   action returns. This transform (provided) puts the mapped fields in place: a 997 for X12, a CONTRL for EDIFACT. It
   also keeps the standard, type and control number for later:

   ```
   (
     /* the mapped fields -> the acknowledgement in the EDI Translation node's JSON model (997 or CONTRL) */
     $a := $exists(output) ? output : $;
     $pad := function($s, $n) { $substring($s & "               ", 0, $n) };
     $c9 := $substring("000000000" & $a.control, -9);
     $n := $string($number($a.control));
     $x12 := $a.standard = "X12";
     $action := $a.status = "A" ? "7" : "4";
     $t := $split($a.ackedType, ":");
     { "standard": $a.standard, "type": $a.ackType, "control": $c9,
       "document": $x12 ? {
         "ISA": { "AuthorizationInformationQualifier_1": "00", "AuthorizationInformation_2": $pad("", 10),
           "SecurityInformationQualifier_3": "00", "SecurityInformation_4": $pad("", 10),
           "SenderIDQualifier_5": "ZZ", "InterchangeSenderID_6": $pad($a.from, 15), "ReceiverIDQualifier_7": "ZZ", "InterchangeReceiverID_8": $pad($a.to, 15),
           "InterchangeDate_9": $a.date, "InterchangeTime_10": $a.time, "InterchangeControlStandardsIdentifier_11": "U",
           "InterchangeControlVersionNumber_12": "00401", "InterchangeControlNumber_13": $c9, "AcknowledgementRequested_14": "0",
           "UsageIndicator_15": "T", "ComponentElementSeparator_16": ">" },
         "Groups": [{
           "GS": { "CodeIdentifyingInformationType_1": "FA", "SenderIDCode_2": $a.from, "ReceiverIDCode_3": $a.to, "Date_4": "20" & $a.date,
             "Time_5": $a.time, "GroupControlNumber_6": $n, "TransactionTypeCode_7": "X", "VersionAndRelease_8": "004010" },
           "Transactions": [{
             "ST": { "TransactionSetIdentifierCode_01": "997", "TransactionSetControlNumber_02": "0001" },
             "AK1": { "FunctionalIdentifierCode_01": $a.functionalId, "GroupControlNumber_02": $a.ackedGroup },
             "AK2Loop1": [{ "AK2": { "TransactionSetIdentifierCode_01": $a.ackedType, "TransactionSetControlNumber_02": $a.ackedMessage },
               "AK5": { "TransactionSetAcknowledgmentCode_01": $a.status } }],
             "AK9": { "FunctionalGroupAcknowledgeCode_01": $a.status, "NumberofTransactionSetsIncluded_02": "1",
               "NumberofReceivedTransactionSets_03": "1", "NumberofAcceptedTransactionSets_04": $a.status = "A" ? "1" : "0" } }] }] } : {
         "UNB": { "SYNTAXIDENTIFIER_1": { "SyntaxIdentifier_1": "UNOC", "SyntaxVersionNumber_2": "3" },
           "INTERCHANGESENDER_2": { "InterchangeSenderIdentification_1": $a.from, "IdentificationCodeQualifier_2": "ZZ" },
           "INTERCHANGERECIPIENT_3": { "InterchangeRecipientIdentification_1": $a.to, "IdentificationCodeQualifier_2": "ZZ" },
           "DATEANDTIMEOFPREPARATION_4": { "Date_1": $a.date, "Time_2": $a.time }, "InterchangeControlReference_5": $c9 },
         "Groups": [{ "Transactions": [{
           "UNH": { "MessageReferenceNumber_01": "1",
             "MessageIdentifier_02": { "MessageType_01": "CONTRL", "MessageVersionNumber_02": "D", "MessageReleaseNumber_03": "3", "ControllingAgencyCoded_04": "UN" } },
           "UCI": { "Interchangecontrolreference_01": $a.ackedInterchange,
             "INTERCHANGESENDER_02": { "InterchangeSenderIdentification_1": $a.to, "IdentificationCodeQualifier_2": "ZZ" },
             "INTERCHANGERECIPIENT_03": { "InterchangeRecipientIdentification_1": $a.from, "IdentificationCodeQualifier_2": "ZZ" },
             "Actioncoded_04": $action },
           "UCMLoop": [{ "UCM": { "Messagereferencenumber_01": $a.ackedMessage,
             "MESSAGEIDENTIFIER_02": { "MessageType_01": $t[0], "MessageVersionNumber_02": $t[1], "MessageReleaseNumber_03": $t[2], "ControllingAgencyCoded_04": $t[3] },
             "Actioncoded_03": $action } }] }] }] } }
   )
   ```

8. **Merge Context**, name `Keep the ack details`: `{ "doc": $ }`.
9. **EDI Translation**, name `Write EDI`:
   - Action: **Write**.
   - Format: `standard = "X12" ? "x12" : "edifact"`.
   - File Contents: `document`.
   - Leave the write options as they are.

   It returns `{ "response": "..." }`, the EDI text. It adds the trailer segments (`SE`/`GE`/`IEA`, `UNT`/`UNZ`) and
   counts the segments for you.
10. **Merge Context**, name `Keep the ack`. The text starts with a byte order mark; this drops it:

    ```
    { "ack": { "standard": $state.context.doc.standard, "type": $state.context.doc.type, "control": $state.context.doc.control,
      "ack": $replace(response, "\uFEFF", "") } }
    ```

11. **Mutate**, name `Save the ack`. Mutation:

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

12. **Response**: `$state.context.ack`.
13. Save and Deploy.
14. Click **Check my work**.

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
per segment and element (`AK3`/`AK4`, `UCS`/`UCD`) when it rejects a file. The EDI Translation node's **Ack**
action builds those from a read interchange; see step 12.
