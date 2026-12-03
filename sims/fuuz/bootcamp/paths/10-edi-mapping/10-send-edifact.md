---
title: "Lab B: send the ORDERS"
minutes: 4
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
check: edi.edifactOrder
---
## Steps

1. Open `bootcampEdiEdifactInbound` and run it from a **Source** node as in step 7, with this payload:

   ```
   {"file":"UNA:+.? '\nUNB+UNOC:3+ACMEBUYER:ZZ+ACMEDETROIT:ZZ+261203:1410+000000906'\nUNH+1+ORDERS:D:96A:UN'\nBGM+220+4500012346+9'\nDTM+137:20261203:102'\nDTM+2:20261210:102'\nNAD+ST+DET01::92++ACME DETROIT DC'\nCUX+2:USD:9'\nLIN+1++BRK-4410-A:BP'\nIMD+F++:::BRAKE ASSEMBLY, FRONT'\nQTY+21:60:PCE'\nPRI+AAA:18.50'\nLIN+2++BRK-5520-C:BP'\nIMD+F++:::BRAKE PAD SET ?+ SHIMS'\nQTY+21:24:CT'\nPRI+AAA:96.00'\nUNS+S'\nCNT+2:2'\nUNT+17+1'\nUNZ+1+000000906'"}
   ```

2. The response has the order id `edifact_ACMEBUYER_4500012346` and the CONTRL:

   ```
   UNB+UNOC:3+ACMEDETROIT:ZZ+ACMEBUYER:ZZ+261203:1827+337182727'UNH+1+CONTRL:D:3:UN'UCI+000000906+ACMEBUYER:ZZ+ACMEDETROIT:ZZ+7'UCM+1+ORDERS:D:96A:UN+7'UNT+4+1'UNZ+1+337182727'
   ```

3. Click **Check my work**.

## You should see

**Passed**: "PO 4500012346: 2 lines (60 EA BRK-4410-A, 24 CS BRK-5520-C), total 3414, CONTRL sent for interchange 000000906."

## If it does not work

- **The EDI file did not read cleanly** with a segment count in `Result.Details`: `UNT` must count the segments of
  the message, `UNH` and `UNT` included (17 here). Paste the payload exactly as given.
- `uom` is empty: `PCE` and `CT` are missing from the lookup table.
