---
title: "Lab A: map the 850 to order rows"
minutes: 15
page: dataMappings
deepLink: /system/orchestration/dataMappings
routeConfirmed: true
screenshot: shots/10-edi-mapping/03-x12-mapping.png
shot:
  show: Data Mapper for bootcampEdiX12850ToOrder with the parsed 850 as the input schema, the For Each "Each line" node, the unit of measure lookup, the formulas and the date nodes, and the order row as the output schema.
  highlight: The For Each node and the Lookup "Unit of measure".
check: edi.x12Mapping
---
The output is one row per order line, with the order header repeated on every row. The flow (step 6) turns the rows
into one order and its lines.

## Steps

1. Click **Open Data Mappings**, then **New**. Use the values in **Name it exactly**.
2. Input schema: the parts of the parsed 850 this mapping reads (the rest of the file can stay out of the schema):

   ```
   {"type":"object","properties":{"standard":{"type":"string"},"BEG":{"type":"object","properties":{"BEG03":{"type":"string"},"BEG05":{"type":"string"}}},"DTM_002":{"type":"object","properties":{"DTM02":{"type":"string"}}},"N1_ST":{"type":"object","properties":{"N104":{"type":"string"}}},"PO1":{"type":"array","items":{"type":"object","properties":{"PO101":{"type":"string"},"PO102":{"type":"string"},"PO103":{"type":"string"},"PO104":{"type":"string"},"PO107":{"type":"string"},"PID":{"type":"object","properties":{"PID05":{"type":"string"}}}}}}}}
   ```

3. Output schema, a list of rows:

   ```
   {"type":"array","items":{"type":"object","properties":{"poNumber":{"type":"string"},"orderDate":{"type":"string"},"requestedDate":{"type":"string"},"shipTo":{"type":"string"},"lineNo":{"type":"number"},"partNumber":{"type":"string"},"description":{"type":"string"},"quantity":{"type":"number"},"uom":{"type":"string"},"unitPrice":{"type":"number"}}}}
   ```

4. Draw the mapping in the Data Mapper:
   - `BEG.BEG03` to `poNumber`, `N1_ST.N104` to `shipTo`.
   - The dates are CCYYMMDD. For `orderDate`: a **Date** node, mode Parse, custom format `YYYYMMDD`, from `BEG.BEG05`,
     then a **Date** node, mode Format, format Date, to `orderDate`. The same for `requestedDate` from `DTM_002.DTM02`.
   - A **For Each** node named `Each line` on `PO1`. Everything below comes from it, so you get one output row per line.
   - **Formula** nodes `number(n)` from `PO101` to `lineNo`, from `PO102` to `quantity` and from `PO104` to
     `unitPrice`. EDI elements are text; the formulas make them numbers.
   - `PO107` to `partNumber`, `PID.PID05` to `description`.
   - A **Lookup Table** named `Unit of measure` with `EA` = `EA`, `PCE` = `EA`, `CA` = `CS`, `CT` = `CS`, and a
     **Lookup** on it from `PO103` to `uom`. Partners send their own codes; the table turns them into yours.
5. Add a test case with the name in **Name it exactly**. Input: the parsed 850 below. Expected output: the two rows
   below. Run it: it passes.

   ```
   {
     "standard": "X12",
     "ISA": {"ISA01":"00","ISA02":"          ","ISA03":"00","ISA04":"          ","ISA05":"ZZ","ISA06":"ACMEBUYER      ","ISA07":"ZZ","ISA08":"ACMEDETROIT    ","ISA09":"261203","ISA10":"1405","ISA11":"U","ISA12":"00401","ISA13":"000000905","ISA14":"0","ISA15":"T","ISA16":">"},
     "GS": {"GS01":"PO","GS02":"ACMEBUYER","GS03":"ACMEDETROIT","GS04":"20261203","GS05":"1405","GS06":"905","GS07":"X","GS08":"004010"},
     "ST": {"ST01":"850","ST02":"0001"},
     "BEG": {"BEG01":"00","BEG02":"SA","BEG03":"4500012345","BEG04":"","BEG05":"20261203"},
     "DTM_002": {"DTM01":"002","DTM02":"20261210"},
     "N1_ST": {"N101":"ST","N102":"ACME DETROIT DC","N103":"92","N104":"DET01","N3":{"N301":"1200 RIVERSIDE DR"}},
     "PO1": [{"PO101":"1","PO102":"120","PO103":"EA","PO104":"18.50","PO105":"","PO106":"BP","PO107":"BRK-4410-A","PID":{"PID01":"F","PID02":"","PID03":"","PID04":"","PID05":"BRAKE ASSEMBLY, FRONT"}},{"PO101":"2","PO102":"48","PO103":"CA","PO104":"96.00","PO105":"","PO106":"BP","PO107":"BRK-5520-C","PID":{"PID01":"F","PID02":"","PID03":"","PID04":"","PID05":"BRAKE PAD SET, REAR"}}],
     "CTT": {"CTT01":"2"},
     "SE": {"SE01":"11","SE02":"0001"},
     "GE": {"GE01":"1","GE02":"905"},
     "IEA": {"IEA01":"1","IEA02":"000000905"}
   }
   ```

   ```
   [
     {"poNumber":"4500012345","shipTo":"DET01","orderDate":"2026-12-03","requestedDate":"2026-12-10","lineNo":1,"partNumber":"BRK-4410-A","description":"BRAKE ASSEMBLY, FRONT","quantity":120,"uom":"EA","unitPrice":18.5},
     {"poNumber":"4500012345","shipTo":"DET01","orderDate":"2026-12-03","requestedDate":"2026-12-10","lineNo":2,"partNumber":"BRK-5520-C","description":"BRAKE PAD SET, REAR","quantity":48,"uom":"CS","unitPrice":96}
   ]
   ```

6. Save and **Deploy**.
7. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data mapping | Name | `bootcampEdiX12850ToOrder` |
| Data mapping | Module | `Bootcamp 301` |
| Data mapping test case | Name | `acmeSample` |

## You should see

**Passed**: "bootcampEdiX12850ToOrder is deployed with 1 test case(s)."

## If it does not work

- The test gives one row: the line fields come from the input schema node, not from the For Each node.
- `quantity` is `"120"`: link through the Formula node, not straight to the output.
- `uom` is empty for line 2: the lookup table has no `CA`.
