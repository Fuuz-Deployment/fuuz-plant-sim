---
title: Wrap-up
minutes: 3
check: self.read
---
You joined enterprise data with plant floor data and closed the loop back to the ERP, and Claude did the building.

## What you learned

- **Request/response** flows (pull, start) do work when asked and answer the caller. **Event driven** flows (count,
  confirm) start on their own: on a device value, or on a change of a row.
- A data change trigger sees only the changed keys after an update. Test the key that matters, and guard against the
  flow triggering itself.
- Keep the counter's last value to turn a running total into increments, and treat the first value as a baseline.
- With Claude building over MCP, your job moves to the spec (the prompt), the review (the plan) and the proof (the
  data and the checks).

## Go further

- Scrap: read the filler's reject counter too, and post it with the confirmation.
- Ask Claude to build a screen for the line lead: the running order, its progress bar, and the last confirmation.
- Notify the planner when a confirmation fails (course 8's channel).
