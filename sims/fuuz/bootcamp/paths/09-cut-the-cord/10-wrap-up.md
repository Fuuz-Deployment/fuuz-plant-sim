---
title: Wrap-up
minutes: 2
check: self.read
---
You cut a plant's internet link and proved the gateway lost nothing.

## What you learned

- Store and forward is a per-subscription setting. Turn it on for data you cannot afford to lose.
- Judge completeness by the source time, not the time Fuuz received the value.
- Test the outage before it happens. A drill on a simulator costs nothing.
- Keep the plant network and the internet link separate. A cut WAN must not stop collection.

## Clean up

Switch `bootcampCordRecorder` off. It records a row every second. Check `http://localhost:4860/wan` says `"up"`.

## Go further

- Repeat with `"mode":"reject"`: the gateway notices the cut at once and reconnects faster.
- Cut for 30 minutes and watch how fast the gateway drains the buffer after the restore.
