---
title: Check the prerequisites
minutes: 2
page: installedPackages
deepLink: /system/configuration/installedPackages
routeConfirmed: false
check: labels.prereqs
---
This course needs the gateway online, the Plant Sim Labels package, the OPC UA Food Plant package with its device,
and the printer simulator you started in the last step.

## Steps

1. Click **Check my work**.
2. Each item shows **Passed** or **Not yet**. For each **Not yet**, do what **How to fix** says, then check again.

## You should see

Every item passes.

## If it does not work

- **Gateway is online fails**: start the gateway container (`docker compose --profile gateway up -d` in `docker/`)
  and wait a minute.
- **Package installed fails**: open **Installed Packages** (the button above). Install the missing package from its
  `.fuuz` file. Install order: the gateway, the simulator packages, then Plant Sim Labels.
- **Device simsFoodPlantOpcua on the gateway fails**: start the food plant simulator. The device must be linked to
  `plant-sim-gateway`.
