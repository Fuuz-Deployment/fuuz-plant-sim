---
title: Cut the uplink
minutes: 4
screenshot: shots/09-cut-the-cord/06-cut.png
shot:
  show: Device Gateways with plant-sim-gateway shown offline; a terminal beside it with the netctl POST answer {"state":"down","mode":"drop",...}.
  highlight: The gateway's offline status.
actions: [cutStart]
check: self.read
---
Mark the start, cut, and leave it cut for at least two minutes.

## Steps

1. Click **I cut the uplink now** below. It records the start of the cut.
2. Right after, on the gateway PC, cut the WAN. PowerShell:

   ```
   Invoke-RestMethod -Method Post -Uri http://localhost:4860/wan -ContentType application/json -Body '{"state":"down","mode":"drop","autoRestoreSec":900}'
   ```

   Or with curl:

   ```
   curl -X POST http://localhost:4860/wan -H "Content-Type: application/json" -d '{"state":"down","mode":"drop","autoRestoreSec":900}'
   ```

   The answer says `"state":"down"`. `autoRestoreSec` brings the link back after 15 minutes if you forget.
3. Wait at least two minutes. Within a minute, Device Gateways shows `plant-sim-gateway` offline. The MES keeps
   running and the gateway keeps reading it.
4. Check **Mark as done** and go to the next step. Do not restore yet if two minutes have not passed.

> Note: The course screens keep working. Only the gateway is cut off; your browser still reaches Fuuz.
