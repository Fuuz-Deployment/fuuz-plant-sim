---
title: Create the Open-Meteo connection
minutes: 5
page: connections
deepLink: /system/integration/connections
routeConfirmed: false
screenshot: shots/07-web-apis/03-connection.png
shot:
  show: New connection form with name bootcampOpenMeteo, the HTTP connector, URL https://api.open-meteo.com and no authentication.
  highlight: The URL field.
check: webApi.connection
---
A connection holds the base address and the credentials of an outside system, so flows only name the connection.
When the address or the key changes, you change it in one place.

## Steps

1. Click **Open Connections**, then **New**.
2. Pick the **HTTP** (REST) connector.
3. Fill in the values in **Name it exactly**. Authentication: none.
4. Make sure **Active** is on. Save.
5. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Connection | Name | `bootcampOpenMeteo` |
| Connection | URL | `https://api.open-meteo.com` |

## You should see

**Passed**: "bootcampOpenMeteo points at https://api.open-meteo.com."
