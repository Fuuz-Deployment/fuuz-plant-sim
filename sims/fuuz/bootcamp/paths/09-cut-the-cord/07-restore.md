---
title: Restore the uplink
minutes: 4
screenshot: shots/09-cut-the-cord/07-restore.png
shot:
  show: 'The netctl page right after Restore. WAN UP badge; 0 buffered, caught up; sent and queued totals equal; the backlog chart climbing to 94 and dropping to 0; "Last drain: 94 values buffered over 91 s, sent in 1 s".'
  highlight: 'The drop in the chart and the Last drain line.'
actions: [cutEnd]
check: cord.cut
---
## Steps

1. On the netctl page, click **Restore**. The badge turns back to **WAN UP**.
2. Right after, click **I restored the uplink now** below.
3. Watch the queue drain. Within seconds of the gateway reconnecting:
   - **Buffered, not sent** drops to 0, and the panel says **caught up**.
   - The backlog chart falls straight down.
   - **Last drain** says how many values were held, for how long, and how fast they went out.
   - **Sent / queued** shows the same number twice: nothing was lost.
4. Device Gateways shows `plant-sim-gateway` online again, usually within a minute.
5. Click **Check my work**.

## You should see

**Passed**: "Cut for 184 s."

## If it does not work

- **lasted 45 s**: cut again (step 6) and wait longer.
- **has not been marked as restored**: click **I restored the uplink now**.
- **Buffered, not sent stays up**: the gateway has not reconnected yet. Give it a minute; it retries on its own.

> Tip: From a terminal instead of the page. PowerShell:
>
> ```
> Invoke-RestMethod -Method Post -Uri http://localhost:4860/wan -ContentType application/json -Body '{"state":"up"}'
> ```
