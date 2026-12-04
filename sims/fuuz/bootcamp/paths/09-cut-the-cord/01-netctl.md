---
title: Check you can cut the uplink
minutes: 3
check: cord.netctl
---
Fuuz cannot see netctl; you confirm it yourself. netctl is the gateway's WAN switch, and its page also shows the
gateway's store-and-forward queue.

## Steps

1. On the PC that runs the gateway, open `http://localhost:4860/ui` in a browser.
2. You see the **WAN UP** badge and the **Store-and-forward queue** panel. The queue may say that there is no queue
   file yet: the gateway creates it when the store-and-forward subscription first runs.
3. Click **Check my work**, then check **Mark as done**.

## If it does not work

- The page does not load: the gateway runs without its netctl sidecar. In `docker/`:

  ```
  docker compose --profile gateway up -d --build gateway netctl
  ```

- The queue panel says `GATEWAY_DATA_DIR is not set`: netctl runs without the gateway's data folder. Run the same
  command; it mounts the folder, which netctl only reads.

> Warning: Do not use `docker network disconnect` instead. It also cuts the gateway from the plant network, so it
> stops collecting, and there is nothing to store and forward.
