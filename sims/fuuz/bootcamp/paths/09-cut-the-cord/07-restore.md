---
title: Restore the uplink
minutes: 4
actions: [cutEnd]
check: cord.cut
---
## Steps

1. On the gateway PC, restore the WAN. PowerShell:

   ```
   Invoke-RestMethod -Method Post -Uri http://localhost:4860/wan -ContentType application/json -Body '{"state":"up"}'
   ```

   Or with curl:

   ```
   curl -X POST http://localhost:4860/wan -H "Content-Type: application/json" -d '{"state":"up"}'
   ```

2. Right after, click **I restored the uplink now** below.
3. Wait until Device Gateways shows `plant-sim-gateway` online again, usually within a minute. The gateway then sends
   the buffered values.
4. Click **Check my work**.

## You should see

**Passed**: "Cut for 184 s."

## If it does not work

- **lasted 45 s**: cut again (step 6) and wait longer.
- **has not been marked as restored**: click **I restored the uplink now**.
