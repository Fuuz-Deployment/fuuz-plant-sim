---
title: Load the sample label formats
minutes: 2
page: labelDesigns
deepLink: /simsLabels/plantSimLabelDesigns
routeConfirmed: true
screenshot: shots/01-print-a-label/05-sample-formats.png
shot:
  show: Label Designs screen after Load sample formats, with the list of designs on the left and zplLabel_MilkCaseDetroit in the list.
  highlight: The Load sample formats button.
check: labels.samples
---
Plant Sim Labels ships sample label designs for each simulator. They are not loaded until you ask, so a tenant keeps
only what it uses.

## Steps

1. Click **Open Label Designs**.
2. Click **Load sample formats**. Wait for the list to fill.
3. Find **Milk case label, Detroit** (`zplLabel_MilkCaseDetroit`) in the list and select it. The preview shows the
   label with sample values.
4. Click **Check my work**.

## You should see

**Passed**: the sample formats are loaded.

## If it does not work

- The button reports an error: the role you use cannot create document designs. Switch to a developer or
  administrator role and try again.
