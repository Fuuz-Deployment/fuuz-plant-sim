---
title: Check the prerequisites
minutes: 2
page: installedPackages
deepLink: /system/configuration/installedPackages
routeConfirmed: false
check: erp.prereqs
---
This course needs the gateway online, the Plant Sim SAP S/4HANA package with its device `simsSapS4`, and the
simulator answering.

## Steps

1. Click **Check my work**.
2. For each **Not yet**, do what **How to fix** says, then check again.

## You should see

Every item passes. **SAP S/4HANA simulator answers** shows the HTTP status of a call to the production order
service.

## If it does not work

- **does not answer through the gateway**: start the simulator. In `sims/`:
  `docker compose -f apps/sap-s4hana/docker-compose.yml up -d`.
- **HTTP 401**: the device's `Authorization` header is wrong. Reinstall the package built with the right password.
