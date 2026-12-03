---
title: Check the prerequisites
minutes: 2
page: installedPackages
deepLink: /system/configuration/installedPackages
routeConfirmed: true
check: floor.prereqs
---
This course needs the gateway online, the SAP S/4HANA simulator answering, and the Food Plant with its filler
running. And Claude connected to the tenant (course 10).

## Steps

1. Click **Check my work**.
2. For each **Not yet**, do what **How to fix** says, then check again.
3. In Claude Code, type `/mcp` and check that the Fuuz server for this tenant is connected.

## You should see

Every item passes.

## If it does not work

- **SAP S/4HANA simulator does not answer**: in `sims/`, `docker compose -f apps/sap-s4hana/docker-compose.yml up -d`.
- **Food Plant device not on the gateway**: start the simulator (`opcua-food-plant`) and check the device
  `simsFoodPlantOpcua` in Devices.
