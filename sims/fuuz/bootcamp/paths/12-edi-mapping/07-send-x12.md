---
title: "Lab A: send the 850"
minutes: 5
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
check: edi.x12Order
---
## Steps

1. Open `bootcampEdiX12Inbound` in the flow designer. From the Toolbox (Debugging), drag a **Source** node onto the
   canvas and link its output to `Read EDI`. Paste this payload (the 850 from step 2, as a JSON string) into the
   Source node's **Payload**, click outside the editor so it keeps the text, then click the run button above the
   Source node:

   ```
   {"file":"ISA*00*          *00*          *ZZ*ACMEBUYER      *ZZ*ACMEDETROIT    *261203*1405*U*00401*000000905*0*T*>~\nGS*PO*ACMEBUYER*ACMEDETROIT*20261203*1405*905*X*004010~\nST*850*0001~\nBEG*00*SA*4500012345**20261203~\nDTM*002*20261210~\nN1*ST*ACME DETROIT DC*92*DET01~\nN3*1200 RIVERSIDE DR~\nPO1*1*120*EA*18.50**BP*BRK-4410-A~\nPID*F****BRAKE ASSEMBLY, FRONT~\nPO1*2*48*CA*96.00**BP*BRK-5520-C~\nPID*F****BRAKE PAD SET, REAR~\nCTT*2~\nSE*11*0001~\nGE*1*905~\nIEA*1*000000905~"}
   ```

2. The **Console** shows each node's input and output. The response has the order id
   `x12_ACMEBUYER_4500012345`, 2 lines, a total of 6828 and the 997:

   ```
   ISA*00*          *00*          *ZZ*ACMEDETROIT    *ZZ*ACMEBUYER      *261203*1826*U*00401*337182651*0*T*>~GS*FA*ACMEDETROIT*ACMEBUYER*20261203*1826*337182651*X*004010~ST*997*0001~AK1*PO*905~AK2*850*0001~AK5*A~AK9*A*1*1*1~SE*6*0001~GE*1*337182651~IEA*1*337182651~
   ```

   The date, time and the ack's own control number are today's; `AK1*PO*905` and `AK2*850*0001` quote the group and
   transaction set of the 850. Click `Read EDI` in the Console to see the interchange the node read, and `Write EDI`
   in the `bootcampEdiAck` run for the 997 as JSON before it became text.
3. Run it a second time. Still one order and two lines: the upsert updated them. Delete the Source node before
   you save the flow; it is only for debugging.
4. Click **Check my work**.

## You should see

**Passed**: "PO 4500012345: 2 lines (120 EA BRK-4410-A, 48 CS BRK-5520-C), total 6828, 997 sent for group 905."

## If it does not work

- `Read EDI` fails with **must have required property 'fileContents'** and the Source output is `{}`: the payload
  was not kept. Click outside the Payload editor before you run. The payload must be `{ "file": "..." }` with the
  whole file, `ISA` first.
- **The EDI file did not read cleanly**: the file breaks the standard. The message lists what `Read EDI` found
  (`Result.Details`); a changed character in the `ISA` segment, which is fixed width, is the usual cause.
- The order has no lines: the Data Mapping node's output is wrapped. `Order and lines` reads `output` when it is
  there; open the node's output in the debugger and compare.
- **There is no BootcampEdiOrder**: the `Save` mutation did not run before `Acknowledge`. Check the order of the nodes.
