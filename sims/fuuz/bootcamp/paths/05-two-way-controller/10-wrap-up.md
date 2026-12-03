---
title: Wrap-up
minutes: 2
check: self.read
---
You read and wrote a PLC from the cloud through the gateway, with the guard rails a plant expects.

## What you learned

- `plcReadTags` reads many tags in one request; `plcWriteTag` writes one.
- Validate before you write. Read back after you write.
- A momentary push button in the PLC is a write of 1; the program resets it.
- Record every write, so you can answer "who changed the speed, and when?"

## Go further

- Add a Screen flow and a form so an operator can change the speed with a reason, and store the reason.
- Limit the change per write (for example 20 bpm), not only the range.
