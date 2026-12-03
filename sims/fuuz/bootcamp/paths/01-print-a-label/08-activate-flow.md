---
title: Switch on the filler signal flow
minutes: 3
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/01-print-a-label/08-activate-flow.png
shot:
  show: Data Flows list filtered on labelsSignal, with labelsSignalFoodPlantOpcua open and its Active switch on.
  highlight: The Active switch of labelsSignalFoodPlantOpcua.
check: labels.signalFlow
---
`labelsSignalFoodPlantOpcua` is an **Integration** flow. Its first node is a Device Subscription node on the
filler's bottle counter `sims.simsFoodPlantOpcua.Filler_ProdProcessedCount`. Each new count goes to the label flows,
which print the milk case label on every 12th bottle. The package installs the flow switched off, so nothing prints
until a printer is set.

## Steps

1. Click **Open Data Flows**.
2. Search for `labelsSignalFoodPlantOpcua` and open it.
3. Switch **Active** on. If the flow has never been deployed, click **Deploy**.
4. Click **Check my work**.

## You should see

**Passed**: "labelsSignalFoodPlantOpcua is active."

## If it does not work

- The flow is missing: Plant Sim Labels is not installed, or an older version is. Reinstall the package.
- Deploy fails because the subscription is missing: the Food Plant package installs it. Check
  `sims.simsFoodPlantOpcua.Filler_ProdProcessedCount` exists in Device Subscriptions.
