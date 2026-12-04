---
course: labels
number: 1
courseTitle: Print a label
summary: Add a network label printer to the gateway, point a ZPL label design at it, print by hand, then let the food plant's filler print a case label every 12 bottles.
sims: [zpl-printer, opcua-food-plant]
packages: [Plant Sim Labels, Plant Sim OPC UA Food Plant]
prereqs: [gateway.online, pkg.labels, pkg.foodPlant, device.foodPlant, labels.printerRunning]
title: What you will build
minutes: 3
check: self.read
---
Plants print labels at the end of the line: case labels, pallet labels, lot tags. The label is a small program in
ZPL, the language Zebra printers speak. Fuuz merges production data into a ZPL design and sends it to the printer
through the gateway, which sits on the plant network next to the printer.

In this course you will:

1. Make sure the gateway has the **TCP Printer** driver.
2. Add the printer device `Labels: Zebra line printer 1 (raw TCP 9100)`. The printer is the ZPL printer simulator at `172.30.0.126:9100`.
3. Load the sample label formats and point the milk case label at your printer.
4. Print one label by hand.
5. Switch on the flow that prints a case label from the filler's bottle counter, and watch labels print by themselves.

## How it fits together

| Piece | Where it lives | What it does |
|---|---|---|
| Label design `zplLabel_MilkCaseDetroit` | Fuuz (Plant Sim Labels) | ZPL template with placeholders, a trigger and a printer |
| Subscription `sims.simsFoodPlantOpcua.Filler_ProdProcessedCount` | Gateway | Sends the filler's bottle count to Fuuz when it changes |
| Flow `labelsSignalFoodPlantOpcua` | Fuuz | Hands each count to the label flows, which print every 12th bottle |
| Device `Labels: Zebra line printer 1 (raw TCP 9100)` | Gateway | Sends raw ZPL to port 9100 of the printer |
| ZPL printer simulator | Your PC, `http://localhost:7126` | Accepts ZPL on port 9100 and draws each label |

> Tip: Keep the printer simulator open in a second browser tab. You will see each label arrive.
