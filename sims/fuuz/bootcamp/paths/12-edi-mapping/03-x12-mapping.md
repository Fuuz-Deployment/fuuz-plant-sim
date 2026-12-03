---
title: "Lab A: map the 850 to order rows"
minutes: 15
page: dataMappings
deepLink: /system/orchestration/dataMappings
routeConfirmed: true
screenshot: shots/12-edi-mapping/03-x12-mapping.png
shot:
  show: Data Mapper for bootcampEdiX12850ToOrder with the 850 transaction as the input schema, the For Each "Each line" node, the For Each and Filter pairs for the ship-to party and the requested date, the unit of measure lookup, the formulas and the date nodes, and the order row as the output schema.
  highlight: The For Each node "Each line" and the Filter "Ship-to party (N1 ST)".
check: edi.x12Mapping
---
The input is one 850 transaction as the EDI Translation node reads it (step 2). The output is one row per order line,
with the order header repeated on every row. The flow (step 6) turns the rows into one order and its lines.

## Steps

1. Click **Open Data Mappings**, then **New**. Use the values in **Name it exactly**.
2. Input schema: the parts of the 850 this mapping reads (the rest of the transaction can stay out of the schema):

   ```
   {"type":"object","properties":{"ST":{"type":"object","properties":{"TransactionSetIdentifierCode_01":{"type":"string"},"TransactionSetControlNumber_02":{"type":"string"}}},"BEG":{"type":"object","properties":{"TransactionSetPurposeCode_01":{"type":"string"},"PurchaseOrderTypeCode_02":{"type":"string"},"PurchaseOrderNumber_03":{"type":"string"},"Date_05":{"type":"string"}}},"DTM":{"type":"array","items":{"type":"object","properties":{"DateTimeQualifier_01":{"type":"string"},"Date_02":{"type":"string"}}}},"N1Loop":{"type":"array","items":{"type":"object","properties":{"N1":{"type":"object","properties":{"EntityIdentifierCode_01":{"type":"string"},"Name_02":{"type":"string"},"IdentificationCodeQualifier_03":{"type":"string"},"IdentificationCode_04":{"type":"string"}}},"N3":{"type":"array","items":{"type":"object","properties":{"AddressInformation_01":{"type":"string"}}}}}}},"PO1Loop":{"type":"array","items":{"type":"object","properties":{"PO1":{"type":"object","properties":{"AssignedIdentification_01":{"type":"string"},"QuantityOrdered_02":{"type":"string"},"UnitorBasisforMeasurementCode_03":{"type":"string"},"UnitPrice_04":{"type":"string"},"ProductServiceIDQualifier_06":{"type":"string"},"ProductServiceID_07":{"type":"string"}}},"PIDLoop":{"type":"array","items":{"type":"object","properties":{"PID":{"type":"object","properties":{"ItemDescriptionType_01":{"type":"string"},"Description_05":{"type":"string"}}}}}}}}},"CTTLoop":{"type":"object","properties":{"CTT":{"type":"object","properties":{"NumberofLineItems_01":{"type":"string"}}}}},"SE":{"type":"object","properties":{"NumberofIncludedSegments_01":{"type":"string"},"TransactionSetControlNumber_02":{"type":"string"}}},"Model":{"type":"string"}}}
   ```

3. Output schema, a list of rows:

   ```
   {"type":"array","items":{"type":"object","properties":{"poNumber":{"type":"string"},"orderDate":{"type":"string"},"requestedDate":{"type":"string"},"shipTo":{"type":"string"},"lineNo":{"type":"number"},"partNumber":{"type":"string"},"description":{"type":"string"},"quantity":{"type":"number"},"uom":{"type":"string"},"unitPrice":{"type":"number"}}}}
   ```

4. Draw the mapping in the Data Mapper:
   - `BEG.PurchaseOrderNumber_03` to `poNumber`.
   - The ship-to party is the `N1Loop` entry whose `N1.EntityIdentifierCode_01` is `ST`. A **For Each** node named
     `Each N1Loop` on `N1Loop`, then a **Filter** node named `Ship-to party (N1 ST)` on it with the condition
     `{ "N1": { "EntityIdentifierCode_01": { "_eq": "ST" } } }`, then `N1.IdentificationCode_04` from the filter to
     `shipTo`.
   - The dates are CCYYMMDD. For `orderDate`: a **Date** node, mode Parse, custom format `YYYYMMDD`, from
     `BEG.Date_05`, then a **Date** node, mode Format, format Date, to `orderDate`.
   - For `requestedDate`: a **For Each** `Each DTM` on `DTM`, a **Filter** `Requested date (DTM 002)` with
     `{ "DateTimeQualifier_01": { "_eq": "002" } }`, then `Date_02` from the filter through the same two Date nodes to
     `requestedDate`.
   - A **For Each** node named `Each line` on `PO1Loop`. Everything below comes from it, so you get one output row per
     line.
   - **Formula** nodes `number(n)` from `PO1.AssignedIdentification_01` to `lineNo`, from `PO1.QuantityOrdered_02`
     to `quantity` and from `PO1.UnitPrice_04` to `unitPrice`. EDI elements are text; the formulas make them numbers.
   - `PO1.ProductServiceID_07` to `partNumber`.
   - The description is in the line's `PIDLoop`: a **For Each** `Each PIDLoop` on the `PIDLoop` of `Each line`, then
     `PID.Description_05` to `description`.
   - A **Lookup Table** named `Unit of measure` with `EA` = `EA`, `PCE` = `EA`, `CA` = `CS`, `CT` = `CS`, and a
     **Lookup** on it from `PO1.UnitorBasisforMeasurementCode_03` to `uom`. Partners send their own codes; the table
     turns them into yours.
5. Add a test case with the name in **Name it exactly**. Input: the 850 transaction below (step 2). Expected output:
   the two rows below. Run it: it passes.

   ```
   {
     "ST": {"TransactionSetIdentifierCode_01":"850","TransactionSetControlNumber_02":"0001"},
     "BEG": {"TransactionSetPurposeCode_01":"00","PurchaseOrderTypeCode_02":"SA","PurchaseOrderNumber_03":"4500012345","Date_05":"20261203"},
     "DTM": [{"DateTimeQualifier_01":"002","Date_02":"20261210"}],
     "N1Loop": [{"N1":{"EntityIdentifierCode_01":"ST","Name_02":"ACME DETROIT DC","IdentificationCodeQualifier_03":"92","IdentificationCode_04":"DET01"},"N3":[{"AddressInformation_01":"1200 RIVERSIDE DR"}]}],
     "PO1Loop": [{"PO1":{"AssignedIdentification_01":"1","QuantityOrdered_02":"120","UnitorBasisforMeasurementCode_03":"EA","UnitPrice_04":"18.50","ProductServiceIDQualifier_06":"BP","ProductServiceID_07":"BRK-4410-A"},"PIDLoop":[{"PID":{"ItemDescriptionType_01":"F","Description_05":"BRAKE ASSEMBLY, FRONT"}}]},{"PO1":{"AssignedIdentification_01":"2","QuantityOrdered_02":"48","UnitorBasisforMeasurementCode_03":"CA","UnitPrice_04":"96.00","ProductServiceIDQualifier_06":"BP","ProductServiceID_07":"BRK-5520-C"},"PIDLoop":[{"PID":{"ItemDescriptionType_01":"F","Description_05":"BRAKE PAD SET, REAR"}}]}],
     "CTTLoop": {"CTT":{"NumberofLineItems_01":"2"}},
     "SE": {"NumberofIncludedSegments_01":"11","TransactionSetControlNumber_02":"0001"},
     "Model": "EdiNation.X12.ASC.004010"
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

- The test gives one row: the line fields come from the input schema node, not from the For Each node `Each line`.
- `shipTo` or `requestedDate` is empty: a path through a list (`N1Loop`, `DTM`) does not resolve by itself. Link the
  list to a For Each node, the For Each node to the Filter, and take the field from the Filter.
- The Filter passes nothing: its condition names the fields inside one entry (`DateTimeQualifier_01`), not the list.
- `quantity` is `"120"`: link through the Formula node, not straight to the output.
- `uom` is empty for line 2: the lookup table has no `CA`.
