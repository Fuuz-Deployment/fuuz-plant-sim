---
title: Print one label by hand
minutes: 3
page: labelDesigns
deepLink: /simsLabels/plantSimLabelDesigns
routeConfirmed: true
screenshot: shots/01-print-a-label/07-print-now.png
shot:
  show: Label Designs with zplLabel_MilkCaseDetroit selected, its History tab open and the newest row printed.
  highlight: The Print now button.
check: labels.printed
---
Before you automate anything, print once by hand. If this fails, the cause is the printer path (driver, device,
network), not the automation.

## Steps

1. In Label Designs, select **Milk case label, Detroit**.
2. Click **Print now**. It prints at once on the design's printer, `Labels: Zebra line printer 1 (raw TCP 9100)`;
   there is no dialog.
3. Switch to the printer simulator tab (`http://localhost:7126`). The label appears within a few seconds.
4. Back in Label Designs, open the **History** tab. The newest row shows **printed**.
5. Click **Check my work**.

## You should see

**Passed**: "Label zplLabel_MilkCaseDetroit printed on Labels: Zebra line printer 1 (raw TCP 9100) at ..."

## If it does not work

- **did not print: ... driver ...**: the gateway has no TCP Printer driver. Go back to step 3.
- **did not print: ... ECONNREFUSED / timeout**: the gateway cannot reach `172.30.0.126:9100`. Is the printer
  simulator running? Is the gateway on the `plant-floor` network?
- The label printed but looks wrong: that is the design, not the printer. The preview and the simulator draw the
  same ZPL.
