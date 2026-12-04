---
title: Cut the uplink
minutes: 4
screenshot: shots/09-cut-the-cord/06-cut.png
shot:
  show: 'The netctl page (localhost:4860/ui) two minutes into a cut. WAN CUT badge; 130 values buffered, not sent; 1.0 collected/s and 0.0 sent to Fuuz/s; the backlog chart climbing; the store-and-forward subscription with 130 buffered; the newest buffered MES clock values.'
  highlight: 'Buffered, not sent, and the climbing backlog.'
actions: [cutStart]
check: self.read
---
Mark the start, cut, and leave it cut for at least two minutes. Watch the gateway keep the values it cannot send.

## Steps

1. Click **I cut the uplink now** below. It records the start of the cut.
2. Right after, on the netctl page (`http://localhost:4860/ui`), click **Cut the uplink**. The badge turns to
   **WAN CUT**. The link comes back by itself after 15 minutes if you forget.
3. Watch the **Store-and-forward queue**:
   - **Buffered, not sent** climbs by about one a second: the MES clock, read every second.
   - **Sent to Fuuz / s** drops to 0.
   - **Newest buffered values** lists the clock readings the gateway holds, newest first.
4. Wait at least two minutes. Within a minute, Device Gateways shows `plant-sim-gateway` offline. The MES keeps
   running and the gateway keeps reading it.
5. Check **Mark as done** and go to the next step. Do not restore yet if two minutes have not passed.

> Note: The course screens keep working. Only the gateway is cut off; your browser still reaches Fuuz.

> Tip: Without a browser on the gateway PC, cut from a terminal. PowerShell:
>
> ```
> Invoke-RestMethod -Method Post -Uri http://localhost:4860/wan -ContentType application/json -Body '{"state":"down","mode":"drop","autoRestoreSec":900}'
> ```
>
> `GET http://localhost:4860/buffer` returns the same queue numbers as JSON.
