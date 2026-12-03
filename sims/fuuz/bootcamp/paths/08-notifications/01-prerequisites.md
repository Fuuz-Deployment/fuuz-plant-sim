---
title: Check the prerequisites
minutes: 2
page: installedPackages
deepLink: /system/configuration/installedPackages
routeConfirmed: false
check: notify.prereqs
---
This course needs the gateway online and the Cheese Plant package with its device `simsCheeseLogix`.

## Steps

1. Click **Check my work**.
2. For each **Not yet**, do what **How to fix** says, then check again.

## If it does not work

- **Device simsCheeseLogix** fails: start the cheese plant. In `sims/`:
  `docker compose -f apps/enip-cheese/docker-compose.yml up -d --build`. Its UI is `http://localhost:7092`.
