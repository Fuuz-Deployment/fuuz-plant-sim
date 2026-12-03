---
title: "Lab A: build the inbound flow"
minutes: 12
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/10-edi-mapping/06-x12-flow.png
shot:
  show: Flow designer for bootcampEdiX12Inbound (System) with Request, Transform "Parse EDI", Set Context, the Data Mapping node, Transform "Order and lines", Merge Context, Mutate "Save", Execute Flow "Acknowledge" and Response.
  highlight: The Data Mapping node and the Mutate "Save".
check: edi.x12Flow
---
Input `{ "file": "<the EDI text>" }`. This is the ETL: extract (parse), transform (map, shape), load (upsert), then
answer.

## Steps

1. Create the flow `bootcampEdiX12Inbound` with type **System** (values in **Name it exactly**).
2. **Request**.
3. **Transform**, name `Parse EDI` (provided; it reads X12 and EDIFACT):

   ```
   (
     /* Parse EDI: one X12 or EDIFACT interchange (one transaction) -> JSON the Data Mapper can map */
     $t := $replace($type(file) = "string" ? file : $string($), /^\s+|\s+$/, "");
     $x12 := $substring($t, 0, 3) = "ISA";
     $una := $substring($t, 0, 3) = "UNA";
     $x12 or $una or $substring($t, 0, 3) = "UNB" ? true : $error("Not an EDI file: it must start with ISA (X12) or UNA / UNB (EDIFACT).");
     /* separators: X12 reads them from fixed ISA positions, EDIFACT from UNA (or the defaults) */
     $el := $x12 ? $substring($t, 3, 1) : $una ? $substring($t, 4, 1) : "+";
     $co := $x12 ? $substring($t, 104, 1) : $una ? $substring($t, 3, 1) : ":";
     $rel := $x12 ? "" : $una ? $substring($t, 6, 1) : "?";
     $sg := $x12 ? $substring($t, 105, 1) : $una ? $substring($t, 8, 1) : "'";
     $body := $una ? $substring($t, 9) : $t;
     /* EDIFACT release character: ?' ?+ ?: ?? are data, not separators */
     $body := $rel = "" or $rel = " " ? $body :
       $replace($replace($replace($replace($body, $rel & $rel, "\u0001"), $rel & $sg, "\u0002"), $rel & $el, "\u0003"), $rel & $co, "\u0004");
     $data := function($s) { $replace($replace($replace($replace($s, "\u0001", $rel), "\u0002", $sg), "\u0003", $el), "\u0004", $co) };
     /* one segment -> { "tag": "BEG", "obj": { "BEG01": "00", ... } }; composite elements also as BEG01_1, BEG01_2 ... */
     $segment := function($s) { (
       $p := $split($s, $el);
       $tag := $p[0];
       $fields := $map($p, function($v, $i) { $i = 0 ? {} : (
         $n := $tag & ($i < 10 ? "0" : "") & $string($i);
         $merge([{ $n: $data($v) },
           $tag != "ISA" and $co != "" and $contains($v, $co) ? $merge($map($split($v, $co), function($c, $j) { { $n & "_" & $string($j + 1): $data($c) } })) : {}])
       ) });
       { "tag": $tag, "obj": $merge($fields) }
     ) };
     $segs := [$split($body, $sg).$replace($, /^\s+|\s+$/, "")[$ != ""].$segment($)];
     /* the standard's structure: loops (a segment and the segments that belong to it) and qualified segments */
     $loops := $x12 ? { "PO1": ["PID", "PO4", "REF", "DTM", "SAC"], "N1": ["N2", "N3", "N4", "PER", "REF"] }
                    : { "LIN": ["PIA", "IMD", "QTY", "PRI", "MOA", "DTM", "RFF", "FTX"], "NAD": ["CTA", "COM", "RFF", "LOC"] };
     $lists := $x12 ? ["PO1"] : ["LIN"];
     $keys := $x12 ? { "DTM": "DTM01", "N1": "N101", "REF": "REF01", "PER": "PER01" }
                   : { "DTM": "DTM01_1", "NAD": "NAD01", "QTY": "QTY01_1", "PRI": "PRI01_1", "RFF": "RFF01_1", "MOA": "MOA01_1", "CUX": "CUX01_1" };
     $count($segs[tag in ["ST", "UNH"]]) = 1 ? true : $error("This course takes one transaction per file (one ST or UNH).");
     /* which loop each segment belongs to (-1: none, or the index of the segment that opened the loop) */
     $owner := $reduce($segs, function($acc, $s, $i) { (
       $open := $lookup($loops, $s.tag);
       $cur := $acc.cur;
       $now := $exists($open) ? $i : ($cur >= 0 and $s.tag in $lookup($loops, $segs[$cur].tag) ? $cur : -1);
       { "cur": $now, "own": $append($acc.own, [$exists($open) ? -2 : $now]) }
     ) }, { "cur": -1, "own": [] }).own;
     /* a list of segments -> one object: a qualified segment under <tag>_<qualifier> (DTM_137, N1_ST), a loop as a list,
        any other segment under its tag */
     $group := function($list) { $merge($map($list, function($s) { (
       $k := $lookup($keys, $s.tag);
       $s.tag in $lists ? { $s.tag: [$list[tag = $s.tag].obj] } :
       $exists($k) ? { $s.tag & "_" & $lookup($s.obj, $k): $s.obj } :
       { $s.tag: $s.obj }
     ) })) };
     /* a loop's first segment carries the segments that belong to it */
     $root := $map($segs, function($s, $i) {
       $owner[$i] = -1 ? $s :
       $owner[$i] = -2 ? { "tag": $s.tag, "obj": $merge([$s.obj, $group($filter($segs, function($c, $j) { $owner[$j] = $i }))]) } :
       { "tag": "" }
     })[tag != ""];
     $merge([{ "standard": $x12 ? "X12" : "EDIFACT" }, $group($root)])
   )
   ```

4. **Set Context**, name `Keep the envelope`: `{ "edi": $ }`. The envelope (partner ids, control numbers) is not in
   the mapping's output, and the next steps need it.
5. **Data Mapping** node with the mapping `bootcampEdiX12850ToOrder`.
6. **Transform**, name `Order and lines`. It turns the rows into one order and its lines and adds the envelope. The
   order id is `<standard>_<partner>_<PO number>`, so the same PO sent twice is the same order:

   ```
   (
     $rows := $type($) = "array" ? $ : $exists(output) ? output : [$];
     $e := $state.context.edi;
     $x12 := $e.standard = "X12";
     $from := $trim($x12 ? $e.ISA.ISA06 : $e.UNB.UNB02_1);
     $to := $trim($x12 ? $e.ISA.ISA08 : $e.UNB.UNB03_1);
     $id := $lowercase($e.standard) & "_" & $from & "_" & $rows[0].poNumber;
     $lines := $rows.{ "id": $id & "_" & $string(lineNo), "orderId": $id, "lineNo": lineNo, "partNumber": partNumber,
       "description": description, "quantity": quantity, "uom": uom, "unitPrice": unitPrice, "amount": $round(quantity * unitPrice, 2) };
     { "order": { "id": $id, "standard": $e.standard, "partnerId": $from, "poNumber": $rows[0].poNumber,
         "orderDate": $rows[0].orderDate, "requestedDate": $rows[0].requestedDate, "shipTo": $rows[0].shipTo,
         "lineCount": $count($lines), "totalAmount": $round($sum($lines.amount), 2), "senderId": $from, "receiverId": $to,
         "interchangeControl": $x12 ? $e.ISA.ISA13 : $e.UNB.UNB05, "groupControl": $x12 ? $e.GS.GS06 : "",
         "messageControl": $x12 ? $e.ST.ST02 : $e.UNH.UNH01, "messageType": $x12 ? $e.ST.ST01 : $e.UNH.UNH02,
         "status": "Received", "receivedAt": $now() },
       "lines": [$lines] }
   )
   ```

7. **Merge Context**, name `Keep the order`: `{ "saved": $ }`.
8. **Mutate**, name `Save`. Upsert creates the order and its lines the first time and updates them when the partner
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

9. **Execute Flow**, name `Acknowledge`: flow `bootcampEdiAck`, payload `{ "orderId": $state.context.saved.order.id }`.
10. **Response**:

    ```
    (
      $a := $exists(ack) ? $ : data;
      $o := $state.context.saved.order;
      { "orderId": $o.id, "lines": $o.lineCount, "total": $o.totalAmount, "ackType": $a.type, "ack": $a.ack }
    )
    ```

11. Save and Deploy.
12. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampEdiX12Inbound` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampEdiX12Inbound is deployed."
