---
title: Check the prerequisites
minutes: 2
page: installedPackages
deepLink: /system/configuration/installedPackages
routeConfirmed: false
check: controller.prereqs
---
This course needs the gateway online, the ControlLogix package with its device `simsLogixL83e`, and the PLC
answering.

## Steps

1. Click **Check my work**.
2. For each **Not yet**, do what **How to fix** says, then check again.

## You should see

Every item passes. **ControlLogix answers** runs `plcStatus` through the gateway.

## If it does not work

- **plcStatus failed**: start the simulator. In `sims/`:
  `docker compose -f apps/enip-logix/docker-compose.yml up -d --build`. Its UI is `http://localhost:7031`.
- The device sits on `sims-logix-gateway` instead of `plant-sim-gateway`: that is fine. Some installs use a second
  gateway for EtherNet/IP; the check accepts both.
