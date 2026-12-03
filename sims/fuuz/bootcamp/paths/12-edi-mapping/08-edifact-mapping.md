---
title: "Lab B: map ORDERS to the same rows"
minutes: 10
page: dataMappings
deepLink: /system/orchestration/dataMappings
routeConfirmed: true
screenshot: shots/12-edi-mapping/08-edifact-mapping.png
shot:
  show: Data Mapper for bootcampEdiOrdersToOrder with the ORDERS message as the input schema, the same output schema and nodes as the X12 mapping, and the For Each and Filter pairs for QTY 21 and PRI AAA.
  highlight: The For Each node on LINLoop and the Filter "Ordered quantity (QTY 21)".
check: edi.edifactMapping
---
Same output, the same kind of nodes; only the input side changes. That is the point of mapping to your own schema: every new
partner or standard is one more mapping, and nothing after it changes.

## Steps

1. In Data Mappings, **New**, with the values in **Name it exactly**.
2. Input schema:

   ```
   {"type":"object","properties":{"UNH":{"type":"object","properties":{"MessageReferenceNumber_01":{"type":"string"},"MessageIdentifier_02":{"type":"object","properties":{"MessageType_01":{"type":"string"},"MessageVersionNumber_02":{"type":"string"},"MessageReleaseNumber_03":{"type":"string"},"ControllingAgencyCoded_04":{"type":"string"}}}}},"BGM":{"type":"object","properties":{"DOCUMENTMESSAGENAME_01":{"type":"object","properties":{"Documentmessagenamecoded_01":{"type":"string"}}},"Documentmessagenumber_02":{"type":"string"},"Messagefunctioncoded_03":{"type":"string"}}},"DTM":{"type":"array","items":{"type":"object","properties":{"DATETIMEPERIOD_01":{"type":"object","properties":{"Datetimeperiodqualifier_01":{"type":"string"},"Datetimeperiod_02":{"type":"string"},"Datetimeperiodformatqualifier_03":{"type":"string"}}}}}},"NADLoop":{"type":"array","items":{"type":"object","properties":{"NAD":{"type":"object","properties":{"Partyqualifier_01":{"type":"string"},"PARTYIDENTIFICATIONDETAILS_02":{"type":"object","properties":{"Partyididentification_01":{"type":"string"},"Codelistresponsibleagencycoded_03":{"type":"string"}}},"PARTYNAME_04":{"type":"object","properties":{"Partyname_01":{"type":"string"}}}}}}}},"CUXLoop":{"type":"array","items":{"type":"object","properties":{"CUX":{"type":"object","properties":{"CURRENCYDETAILS_01":{"type":"object","properties":{"Currencydetailsqualifier_01":{"type":"string"},"Currencycoded_02":{"type":"string"},"Currencyqualifier_03":{"type":"string"}}}}}}}},"LINLoop":{"type":"array","items":{"type":"object","properties":{"LIN":{"type":"object","properties":{"Lineitemnumber_01":{"type":"string"},"ITEMNUMBERIDENTIFICATION_03":{"type":"object","properties":{"Itemnumber_01":{"type":"string"},"Itemnumbertypecoded_02":{"type":"string"}}}}},"IMD":{"type":"array","items":{"type":"object","properties":{"Itemdescriptiontypecoded_01":{"type":"string"},"ITEMDESCRIPTION_03":{"type":"object","properties":{"Itemdescription_04":{"type":"string"}}}}}},"QTY":{"type":"array","items":{"type":"object","properties":{"QUANTITYDETAILS_01":{"type":"object","properties":{"Quantityqualifier_01":{"type":"string"},"Quantity_02":{"type":"string"},"Measureunitqualifier_03":{"type":"string"}}}}}},"PRILoop":{"type":"array","items":{"type":"object","properties":{"PRI":{"type":"object","properties":{"PRICEINFORMATION_01":{"type":"object","properties":{"Pricequalifier_01":{"type":"string"},"Price_02":{"type":"string"}}}}}}}}}}},"UNS":{"type":"object","properties":{"Sectionidentification_01":{"type":"string"}}},"CNT":{"type":"array","items":{"type":"object","properties":{"CONTROL_01":{"type":"object","properties":{"Controlqualifier_01":{"type":"string"},"Controlvalue_02":{"type":"string"}}}}}},"UNT":{"type":"object","properties":{"NumberofSegmentsinaMessage_01":{"type":"string"},"MessageReferenceNumber_02":{"type":"string"}}},"Model":{"type":"string"}}}
   ```

3. Output schema: the same as `bootcampEdiX12850ToOrder` (step 3).
4. Draw the mapping with the same nodes as in step 3, from these fields. "For Each + Filter" means a For Each node on
   the list, a Filter node after it with the condition shown, and the field taken from the Filter:

   | Output | X12 850 | EDIFACT ORDERS |
   |---|---|---|
   | `poNumber` | `BEG.PurchaseOrderNumber_03` | `BGM.Documentmessagenumber_02` |
   | `shipTo` | For Each + Filter on `N1Loop`, `N1.IdentificationCode_04` | For Each + Filter on `NADLoop` (`{ "NAD": { "Partyqualifier_01": { "_eq": "ST" } } }`), `NAD.PARTYIDENTIFICATIONDETAILS_02.Partyididentification_01` |
   | `orderDate` (Date parse `YYYYMMDD`, format Date) | `BEG.Date_05` | For Each + Filter on `DTM` (`{ "DATETIMEPERIOD_01": { "Datetimeperiodqualifier_01": { "_eq": "137" } } }`), `DATETIMEPERIOD_01.Datetimeperiod_02` |
   | `requestedDate` (the same) | For Each + Filter on `DTM`, `Date_02` | For Each + Filter on `DTM` (qualifier `2`), `DATETIMEPERIOD_01.Datetimeperiod_02` |
   | For Each `Each line` | `PO1Loop` | `LINLoop` |
   | `lineNo` (Formula `number(n)`) | `PO1.AssignedIdentification_01` | `LIN.Lineitemnumber_01` |
   | `partNumber` | `PO1.ProductServiceID_07` | `LIN.ITEMNUMBERIDENTIFICATION_03.Itemnumber_01` |
   | `description` | For Each on `PIDLoop`, `PID.Description_05` | For Each on `IMD`, `ITEMDESCRIPTION_03.Itemdescription_04` |
   | `quantity` (Formula `number(q)`) | `PO1.QuantityOrdered_02` | For Each on the line's `QTY` + Filter `Ordered quantity (QTY 21)` (`{ "QUANTITYDETAILS_01": { "Quantityqualifier_01": { "_eq": "21" } } }`), `QUANTITYDETAILS_01.Quantity_02` |
   | `uom` (Lookup `Unit of measure`) | `PO1.UnitorBasisforMeasurementCode_03` | The same Filter, `QUANTITYDETAILS_01.Measureunitqualifier_03` |
   | `unitPrice` (Formula `number(p)`) | `PO1.UnitPrice_04` | For Each on the line's `PRILoop` + Filter `Net price (PRI AAA)` (`{ "PRI": { "PRICEINFORMATION_01": { "Pricequalifier_01": { "_eq": "AAA" } } } }`), `PRI.PRICEINFORMATION_01.Price_02` |

5. Add the test case `acmeSample`. Input and expected output:

   ```
   {
     "UNH": {"MessageReferenceNumber_01":"1","MessageIdentifier_02":{"MessageType_01":"ORDERS","MessageVersionNumber_02":"D","MessageReleaseNumber_03":"96A","ControllingAgencyCoded_04":"UN"}},
     "BGM": {"DOCUMENTMESSAGENAME_01":{"Documentmessagenamecoded_01":"220"},"Documentmessagenumber_02":"4500012346","Messagefunctioncoded_03":"9"},
     "DTM": [{"DATETIMEPERIOD_01":{"Datetimeperiodqualifier_01":"137","Datetimeperiod_02":"20261203","Datetimeperiodformatqualifier_03":"102"}},{"DATETIMEPERIOD_01":{"Datetimeperiodqualifier_01":"2","Datetimeperiod_02":"20261210","Datetimeperiodformatqualifier_03":"102"}}],
     "NADLoop": [{"NAD":{"Partyqualifier_01":"ST","PARTYIDENTIFICATIONDETAILS_02":{"Partyididentification_01":"DET01","Codelistresponsibleagencycoded_03":"92"},"PARTYNAME_04":{"Partyname_01":"ACME DETROIT DC"}}}],
     "CUXLoop": [{"CUX":{"CURRENCYDETAILS_01":{"Currencydetailsqualifier_01":"2","Currencycoded_02":"USD","Currencyqualifier_03":"9"}}}],
     "LINLoop": [{"LIN":{"Lineitemnumber_01":"1","ITEMNUMBERIDENTIFICATION_03":{"Itemnumber_01":"BRK-4410-A","Itemnumbertypecoded_02":"BP"}},"IMD":[{"Itemdescriptiontypecoded_01":"F","ITEMDESCRIPTION_03":{"Itemdescription_04":"BRAKE ASSEMBLY, FRONT"}}],"QTY":[{"QUANTITYDETAILS_01":{"Quantityqualifier_01":"21","Quantity_02":"60","Measureunitqualifier_03":"PCE"}}],"PRILoop":[{"PRI":{"PRICEINFORMATION_01":{"Pricequalifier_01":"AAA","Price_02":"18.50"}}}]},{"LIN":{"Lineitemnumber_01":"2","ITEMNUMBERIDENTIFICATION_03":{"Itemnumber_01":"BRK-5520-C","Itemnumbertypecoded_02":"BP"}},"IMD":[{"Itemdescriptiontypecoded_01":"F","ITEMDESCRIPTION_03":{"Itemdescription_04":"BRAKE PAD SET + SHIMS"}}],"QTY":[{"QUANTITYDETAILS_01":{"Quantityqualifier_01":"21","Quantity_02":"24","Measureunitqualifier_03":"CT"}}],"PRILoop":[{"PRI":{"PRICEINFORMATION_01":{"Pricequalifier_01":"AAA","Price_02":"96.00"}}}]}],
     "UNS": {"Sectionidentification_01":"S"},
     "CNT": [{"CONTROL_01":{"Controlqualifier_01":"2","Controlvalue_02":"2"}}],
     "UNT": {"NumberofSegmentsinaMessage_01":"17","MessageReferenceNumber_02":"1"},
     "Model": "EdiNation.Edifact.UN.D96A"
   }
   ```

   ```
   [
     {"poNumber":"4500012346","shipTo":"DET01","orderDate":"2026-12-03","requestedDate":"2026-12-10","lineNo":1,"partNumber":"BRK-4410-A","description":"BRAKE ASSEMBLY, FRONT","quantity":60,"uom":"EA","unitPrice":18.5},
     {"poNumber":"4500012346","shipTo":"DET01","orderDate":"2026-12-03","requestedDate":"2026-12-10","lineNo":2,"partNumber":"BRK-5520-C","description":"BRAKE PAD SET + SHIMS","quantity":24,"uom":"CS","unitPrice":96}
   ]
   ```

6. Run it, save and **Deploy**.
7. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data mapping | Name | `bootcampEdiOrdersToOrder` |
| Data mapping | Module | `Bootcamp 301` |
| Data mapping test case | Name | `acmeSample` |

## You should see

**Passed**: "bootcampEdiOrdersToOrder is deployed with 1 test case(s)."
