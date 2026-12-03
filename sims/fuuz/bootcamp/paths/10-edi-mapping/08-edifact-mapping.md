---
title: "Lab B: map ORDERS to the same rows"
minutes: 10
page: dataMappings
deepLink: /system/orchestration/dataMappings
routeConfirmed: true
screenshot: shots/10-edi-mapping/08-edifact-mapping.png
shot:
  show: Data Mapper for bootcampEdiOrdersToOrder with the parsed ORDERS as the input schema and the same output schema and nodes as the X12 mapping.
  highlight: The For Each node on LIN.
check: edi.edifactMapping
---
Same output, same nodes; only the input side changes. That is the point of mapping to your own schema: every new
partner or standard is one more mapping, and nothing after it changes.

## Steps

1. In Data Mappings, **New**, with the values in **Name it exactly**.
2. Input schema:

   ```
   {"type":"object","properties":{"standard":{"type":"string"},"BGM":{"type":"object","properties":{"BGM02":{"type":"string"}}},"DTM_137":{"type":"object","properties":{"DTM01_2":{"type":"string"}}},"DTM_2":{"type":"object","properties":{"DTM01_2":{"type":"string"}}},"NAD_ST":{"type":"object","properties":{"NAD02_1":{"type":"string"}}},"LIN":{"type":"array","items":{"type":"object","properties":{"LIN01":{"type":"string"},"LIN03_1":{"type":"string"},"IMD":{"type":"object","properties":{"IMD03_4":{"type":"string"}}},"QTY_21":{"type":"object","properties":{"QTY01_2":{"type":"string"},"QTY01_3":{"type":"string"}}},"PRI_AAA":{"type":"object","properties":{"PRI01_2":{"type":"string"}}}}}}}}
   ```

3. Output schema: the same as `bootcampEdiX12850ToOrder` (step 3).
4. Draw the mapping with the same nodes as in step 3, from these fields:

   | Output | X12 850 | EDIFACT ORDERS |
   |---|---|---|
   | `poNumber` | `BEG.BEG03` | `BGM.BGM02` |
   | `shipTo` | `N1_ST.N104` | `NAD_ST.NAD02_1` |
   | `orderDate` (Date parse `YYYYMMDD`, format Date) | `BEG.BEG05` | `DTM_137.DTM01_2` |
   | `requestedDate` (the same) | `DTM_002.DTM02` | `DTM_2.DTM01_2` |
   | For Each `Each line` | `PO1` | `LIN` |
   | `lineNo` (Formula `number(n)`) | `PO101` | `LIN01` |
   | `partNumber` | `PO107` | `LIN03_1` |
   | `description` | `PID.PID05` | `IMD.IMD03_4` |
   | `quantity` (Formula `number(q)`) | `PO102` | `QTY_21.QTY01_2` |
   | `uom` (Lookup `Unit of measure`) | `PO103` | `QTY_21.QTY01_3` |
   | `unitPrice` (Formula `number(p)`) | `PO104` | `PRI_AAA.PRI01_2` |

5. Add the test case `acmeSample`. Input and expected output:

   ```
   {
     "standard": "EDIFACT",
     "UNB": {"UNB01":"UNOC:3","UNB01_1":"UNOC","UNB01_2":"3","UNB02":"ACMEBUYER:ZZ","UNB02_1":"ACMEBUYER","UNB02_2":"ZZ","UNB03":"ACMEDETROIT:ZZ","UNB03_1":"ACMEDETROIT","UNB03_2":"ZZ","UNB04":"261203:1410","UNB04_1":"261203","UNB04_2":"1410","UNB05":"000000906"},
     "UNH": {"UNH01":"1","UNH02":"ORDERS:D:96A:UN","UNH02_1":"ORDERS","UNH02_2":"D","UNH02_3":"96A","UNH02_4":"UN"},
     "BGM": {"BGM01":"220","BGM02":"4500012346","BGM03":"9"},
     "DTM_137": {"DTM01":"137:20261203:102","DTM01_1":"137","DTM01_2":"20261203","DTM01_3":"102"},
     "DTM_2": {"DTM01":"2:20261210:102","DTM01_1":"2","DTM01_2":"20261210","DTM01_3":"102"},
     "NAD_ST": {"NAD01":"ST","NAD02":"DET01::92","NAD02_1":"DET01","NAD02_2":"","NAD02_3":"92","NAD03":"","NAD04":"ACME DETROIT DC"},
     "CUX_2": {"CUX01":"2:USD:9","CUX01_1":"2","CUX01_2":"USD","CUX01_3":"9"},
     "LIN": [{"LIN01":"1","LIN02":"","LIN03":"BRK-4410-A:BP","LIN03_1":"BRK-4410-A","LIN03_2":"BP","IMD":{"IMD01":"F","IMD02":"","IMD03":":::BRAKE ASSEMBLY, FRONT","IMD03_1":"","IMD03_2":"","IMD03_3":"","IMD03_4":"BRAKE ASSEMBLY, FRONT"},"QTY_21":{"QTY01":"21:60:PCE","QTY01_1":"21","QTY01_2":"60","QTY01_3":"PCE"},"PRI_AAA":{"PRI01":"AAA:18.50","PRI01_1":"AAA","PRI01_2":"18.50"}},{"LIN01":"2","LIN02":"","LIN03":"BRK-5520-C:BP","LIN03_1":"BRK-5520-C","LIN03_2":"BP","IMD":{"IMD01":"F","IMD02":"","IMD03":":::BRAKE PAD SET + SHIMS","IMD03_1":"","IMD03_2":"","IMD03_3":"","IMD03_4":"BRAKE PAD SET + SHIMS"},"QTY_21":{"QTY01":"21:24:CT","QTY01_1":"21","QTY01_2":"24","QTY01_3":"CT"},"PRI_AAA":{"PRI01":"AAA:96.00","PRI01_1":"AAA","PRI01_2":"96.00"}}],
     "UNS": {"UNS01":"S"},
     "CNT": {"CNT01":"2:2","CNT01_1":"2","CNT01_2":"2"},
     "UNT": {"UNT01":"18","UNT02":"1"},
     "UNZ": {"UNZ01":"1","UNZ02":"000000906"}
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
