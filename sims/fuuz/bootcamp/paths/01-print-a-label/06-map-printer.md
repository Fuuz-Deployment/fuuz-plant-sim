---
title: Point the milk case label at your printer
minutes: 4
page: labelDesigns
deepLink: /simsLabels/plantSimLabelDesigns
routeConfirmed: true
screenshot: shots/01-print-a-label/06-map-printer.png
shot:
  show: Label Designs with zplLabel_MilkCaseDetroit selected and its Mapping tab open; the printer drop-down set to Labels Zebra line printer 1 (raw TCP 9100) (tcpPrinter).
  highlight: The printer drop-down and the Save button.
check: labels.designPrinter
---
A label design says where its data comes from (the trigger), how each placeholder is filled and which printer
prints it. The placeholders are filled by a native Fuuz **Data Mapping** (`labelMap_MilkCase`), run by its own mapping
flow (`labelMapMilkCase`): the label event goes in, the placeholder values come out. The milk case label already
listens to the filler counter and prints every 12 bottles. It has no printer yet: without one, labels are recorded
but not printed.

## Steps

1. In Label Designs, select **Milk case label, Detroit**.
2. Open the **Mapping** tab.
3. In the **Printer** drop-down, pick `Labels: Zebra line printer 1 (raw TCP 9100) (tcpPrinter)`. The list shows device
   names with the driver in brackets.
4. Optional: under **Placeholder mapping**, click **Open in the Data Mapper** to see the mapping. The input schema
   (the event) is on the left, the placeholders on the right, with constants, date formats and a formula in between.
   Pick the **Sample message** test case and run it to see the values.
5. Click **Test with sample**. The preview fills with the values the Data Mapping gives for the sample message.
6. Click **Save**. A green bar confirms: "Saved zplLabel_MilkCaseDetroit version ...".
7. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Label design | Printer | `Labels: Zebra line printer 1 (raw TCP 9100)` |

## You should see

**Passed**: "zplLabel_MilkCaseDetroit prints on Labels: Zebra line printer 1 (raw TCP 9100)."

## If it does not work

- Your printer is not in the drop-down: the list shows devices whose driver type is printer. Check the device's
  driver (step 4).
- The preview shows orange placeholders after **Test with sample**: the Data Mapping did not give them a value. The
  answer names the mapping error, if any. A value looked up in a table (a SKU, a VIN code) needs a row in that table.
- The check still shows the old printer: the check reads the deployed design. Click **Save** again and wait for the
  confirmation.
