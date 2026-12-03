---
title: Read an EDI file
minutes: 6
check: self.read
---
Here is the X12 850. Each line is a **segment**: a tag, then **elements** separated by `*`, ended by `~`.

```
ISA*00*          *00*          *ZZ*ACMEBUYER      *ZZ*ACMEDETROIT    *261203*1405*U*00401*000000905*0*T*>~
GS*PO*ACMEBUYER*ACMEDETROIT*20261203*1405*905*X*004010~
ST*850*0001~
BEG*00*SA*4500012345**20261203~
DTM*002*20261210~
N1*ST*ACME DETROIT DC*92*DET01~
N3*1200 RIVERSIDE DR~
PO1*1*120*EA*18.50**BP*BRK-4410-A~
PID*F****BRAKE ASSEMBLY, FRONT~
PO1*2*48*CA*96.00**BP*BRK-5520-C~
PID*F****BRAKE PAD SET, REAR~
CTT*2~
SE*11*0001~
GE*1*905~
IEA*1*000000905~
```

And the same order as EDIFACT ORDERS. Elements are separated by `+`, parts of an element (components) by `:`,
segments end with `'`:

```
UNA:+.? '
UNB+UNOC:3+ACMEBUYER:ZZ+ACMEDETROIT:ZZ+261203:1410+000000906'
UNH+1+ORDERS:D:96A:UN'
BGM+220+4500012346+9'
DTM+137:20261203:102'
DTM+2:20261210:102'
NAD+ST+DET01::92++ACME DETROIT DC'
CUX+2:USD:9'
LIN+1++BRK-4410-A:BP'
IMD+F++:::BRAKE ASSEMBLY, FRONT'
QTY+21:60:PCE'
PRI+AAA:18.50'
LIN+2++BRK-5520-C:BP'
IMD+F++:::BRAKE PAD SET ?+ SHIMS'
QTY+21:24:CT'
PRI+AAA:96.00'
UNS+S'
CNT+2:2'
UNT+17+1'
UNZ+1+000000906'
```

## What to look for

- **Envelopes.** X12 wraps the transaction in `ISA`/`IEA` (interchange), `GS`/`GE` (functional group) and `ST`/`SE`
  (transaction set). EDIFACT uses `UNB`/`UNZ` (interchange) and `UNH`/`UNT` (message). Each envelope carries a
  **control number**: `000000905`, `905` and `0001` in the X12 file. The acknowledgement must quote them back.
- **Separators.** X12 has no separator settings: the `ISA` segment is fixed width (106 characters), so the element
  separator is character 4 and the segment terminator is character 106. EDIFACT can declare its own in `UNA`
  (`UNA:+.? '`: component `:`, element `+`, decimal `.`, release `?`, segment `'`).
- **The release character.** In EDIFACT, `?` makes the next character data: `BRAKE PAD SET ?+ SHIMS` is the text
  `BRAKE PAD SET + SHIMS`, not two elements.
- **Qualifiers.** Some segments repeat with a code that says what they are: `DTM*002` is the requested delivery date,
  `N1*ST` is the ship-to party, EDIFACT `DTM+137` is the document date and `DTM+2` the delivery date.
- **Loops.** `PO1` (EDIFACT `LIN`) starts a line; the segments after it (`PID`, or `IMD`, `QTY`, `PRI`) belong to that
  line until the next one starts.

## What the EDI Translation node makes of it

In step 6 an **EDI Translation** node, action **Read**, takes the file. It finds the separators, checks the file
against the standard (the 850 of X12 4010, ORDERS of EDIFACT D.96A) and returns a list of interchanges, one per file.
Each interchange has its envelope (`ISA` and `GS`, or `UNB`), a `Result` (`"Status": "success"` when the file is
valid) and `Groups[].Transactions[]`, the transactions. This is the 850 transaction of the sample:

```json
{
  "ST": {
    "TransactionSetIdentifierCode_01": "850",
    "TransactionSetControlNumber_02": "0001"
  },
  "BEG": {
    "TransactionSetPurposeCode_01": "00",
    "PurchaseOrderTypeCode_02": "SA",
    "PurchaseOrderNumber_03": "4500012345",
    "Date_05": "20261203"
  },
  "DTM": [
    {
      "DateTimeQualifier_01": "002",
      "Date_02": "20261210"
    }
  ],
  "N1Loop": [
    {
      "N1": {
        "EntityIdentifierCode_01": "ST",
        "Name_02": "ACME DETROIT DC",
        "IdentificationCodeQualifier_03": "92",
        "IdentificationCode_04": "DET01"
      },
      "N3": [
        {
          "AddressInformation_01": "1200 RIVERSIDE DR"
        }
      ]
    }
  ],
  "PO1Loop": [
    {
      "PO1": {
        "AssignedIdentification_01": "1",
        "QuantityOrdered_02": "120",
        "UnitorBasisforMeasurementCode_03": "EA",
        "UnitPrice_04": "18.50",
        "ProductServiceIDQualifier_06": "BP",
        "ProductServiceID_07": "BRK-4410-A"
      },
      "PIDLoop": [
        {
          "PID": {
            "ItemDescriptionType_01": "F",
            "Description_05": "BRAKE ASSEMBLY, FRONT"
          }
        }
      ]
    },
    {
      "PO1": {
        "AssignedIdentification_01": "2",
        "QuantityOrdered_02": "48",
        "UnitorBasisforMeasurementCode_03": "CA",
        "UnitPrice_04": "96.00",
        "ProductServiceIDQualifier_06": "BP",
        "ProductServiceID_07": "BRK-5520-C"
      },
      "PIDLoop": [
        {
          "PID": {
            "ItemDescriptionType_01": "F",
            "Description_05": "BRAKE PAD SET, REAR"
          }
        }
      ]
    }
  ],
  "CTTLoop": {
    "CTT": {
      "NumberofLineItems_01": "2"
    }
  },
  "SE": {
    "NumberofIncludedSegments_01": "11",
    "TransactionSetControlNumber_02": "0001"
  },
  "Model": "EdiNation.X12.ASC.004010"
}
```

- Every element is named by the standard and numbered by its position: `BEG.PurchaseOrderNumber_03` is BEG03.
- Segments that can repeat are lists, even with one entry: `DTM`, and in EDIFACT `IMD` and `QTY`. The qualifier stays
  a field (`DateTimeQualifier_01` `002`), so the mapping picks the entry it wants with a filter.
- Loops (a segment and the ones that belong to it) are lists of objects named `...Loop`: `PO1Loop`, each with its
  `PO1` and `PIDLoop`; EDIFACT `LINLoop` with `LIN`, `IMD`, `QTY` and `PRILoop`.
- EDIFACT components are objects: `DTM+137:20261203:102` is
  `{ "DATETIMEPERIOD_01": { "Datetimeperiodqualifier_01": "137", "Datetimeperiod_02": "20261203", ... } }`.
- The release character is applied: the ORDERS description reads `BRAKE PAD SET + SHIMS`.

That transaction is the "raw file schema" you map in the next step. Mark this step as done when you have read it.
