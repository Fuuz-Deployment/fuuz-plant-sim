---
title: Switch on the filler signal flow
minutes: 3
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/01-print-a-label/08-activate-flow.png
shot:
  show: The Details tab of data flow labelsSignalFoodPlantOpcua with Active ticked, before saving.
  highlight: The Active check box and the Save button.
check: labels.signalFlow
---
`labelsSignalFoodPlantOpcua` is an **Integration** flow. Its first node is a Device Subscription node on the
filler's bottle counter `sims.simsFoodPlantOpcua.Filler_ProdProcessedCount`. Each new count goes to the label flows,
which print the milk case label on every 12th bottle. The package installs the flow switched off, so nothing prints
until a printer is set.

## Steps

1. Click **Open Data Flows**.
2. Type `labelsSignalFoodPlantOpcua` in the **Name** filter, click the magnifier, then click the flow's name.
3. On the **Details** tab, click the **Active** check box until it shows a tick. It has three states: empty, a dash
   and a tick, so from empty it takes two clicks. Then click **Save** (the orange disk). A green message confirms.
   **Current Deployment** already shows `1.0.0`: the package deployed the flow, so there is nothing to deploy.
4. Click **Check my work**.

## You should see

**Passed**: "labelsSignalFoodPlantOpcua is active."

## If it does not work

- **Error modifying data: Cannot set non-null field active to null**: you saved with the dash showing. Reload the
  page, click **Active** until it shows a tick, and save again.
- The flow is missing: Plant Sim Labels is not installed, or an older version is. Reinstall the package.
- Deploy fails because the subscription is missing: the Food Plant package installs it. Check
  `sims.simsFoodPlantOpcua.Filler_ProdProcessedCount` exists in Device Subscriptions.
