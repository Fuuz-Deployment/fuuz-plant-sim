---
title: Confirm the baseline
minutes: 3
check: cord.baseline
---
Before you break anything, prove it works: one value a second, no gaps.

## Steps

1. Wait two minutes after activating the flow.
2. Click **Check my work**.

## You should see

**Passed**: "118 ticks in the last 2 minutes, none missing."

## If it does not work

- **No ticks**: the flow does not run. Watch `bootcamp.simsMesOpcua.MesTimeBuffered` in Event Explorer.
- **with a gap**: the gateway or the MES hiccupped. Wait and check again. A steady baseline is the point of this step.
- `sourceTime` is empty in **What my flows recorded**: the message has another shape. Look at one in Event Explorer
  and adjust `Tick`.
