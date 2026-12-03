---
title: Check the prerequisites
minutes: 2
page: installedPackages
deepLink: /system/configuration/installedPackages
routeConfirmed: false
check: mapping.prereqs
---
This course needs the gateway online and the MQTT Factory package with its device `simsMqttFactory`.

## Steps

1. Click **Check my work**.
2. For each **Not yet**, do what **How to fix** says, then check again.

## If it does not work

- **Device simsMqttFactory** fails: start the MQTT factory. In `sims/`:
  `docker compose -f apps/mqtt-factory/docker-compose.yml up -d --build`. Its UI is `http://localhost:7051`.
