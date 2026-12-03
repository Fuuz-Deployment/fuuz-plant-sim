---
title: Start the printer simulator
minutes: 3
check: labels.printerRunning
---
The printer is a simulator that runs in Docker on the PC that runs the other simulators. Fuuz cannot see your PC,
so you confirm this step yourself.

## Steps

1. On the simulator PC, open a terminal in the `sims` folder of the repository.
2. Start the printer if it is not running:

   ```
   docker compose -f apps/zpl-printer/docker-compose.yml up -d --build
   ```

3. Open `http://localhost:7126` in a browser. You see a drawing of a printer with the status **READY** and an empty
   label history.
4. Click **Check my work**, then check **Mark as done**.

## You should see

The printer page shows **READY**. The printer listens for ZPL on `172.30.0.126:9100` on the `plant-floor` network,
which the gateway can reach.

## If it does not work

- `docker compose ps` in `apps/zpl-printer` shows whether the container runs. `docker logs` on it shows why not.
- Port 7126 is taken: another program uses it. Stop that program or change the port mapping in the compose file.
