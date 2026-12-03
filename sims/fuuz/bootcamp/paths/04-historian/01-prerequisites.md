---
title: Check the prerequisites
minutes: 2
page: installedPackages
deepLink: /system/configuration/installedPackages
routeConfirmed: false
check: historian.prereqs
---
This course needs the gateway online, the Plant Sim Historian package with its device `simsHistorian`, the historian
answering, and the OPC UA Food Plant package (for the live silo level).

## Steps

1. Click **Check my work**.
2. For each **Not yet**, do what **How to fix** says, then check again.

## You should see

Every item passes. **Historian answers** runs `SELECT 1` on QuestDB through the gateway.

## If it does not work

- **does not answer**: start the historian. In `sims/`:
  `docker compose -f apps/historian/docker-compose.yml up -d --build`. Its console is `http://localhost:9124`.
- **HTTP 401**: the device's `Authorization` header does not match the database password.
