---
title: Check you can cut the uplink
minutes: 3
check: cord.netctl
---
Fuuz cannot see netctl; you confirm it yourself.

## Steps

1. On the PC that runs the gateway, open `http://localhost:4860/wan` in a browser.
2. You see `{"state":"up", ...}`.
3. Click **Check my work**, then check **Mark as done**.

## If it does not work

- The page does not load: the gateway runs without its netctl sidecar. In `docker/`:

  ```
  docker compose --profile gateway up -d gateway netctl
  ```

> Warning: Do not use `docker network disconnect` instead. It also cuts the gateway from the plant network, so it
> stops collecting, and there is nothing to store and forward.
