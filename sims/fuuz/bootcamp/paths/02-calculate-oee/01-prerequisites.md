---
title: Check the prerequisites
minutes: 2
page: installedPackages
deepLink: /system/configuration/installedPackages
routeConfirmed: false
check: oee.prereqs
---
This course needs the gateway online and the OPC UA MES package with its device `simsMesOpcua`.

## Steps

1. Click **Check my work**.
2. For each **Not yet**, do what **How to fix** says, then check again.

## You should see

Every item passes.

## If it does not work

- **Device simsMesOpcua on the gateway** fails: start the MES simulator. In `sims/`:
  `docker compose -f apps/opcua-mes/docker-compose.yml up -d --build`. Its UI is `http://localhost:7012`.
