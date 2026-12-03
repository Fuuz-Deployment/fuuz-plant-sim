---
title: Wrap-up
minutes: 2
check: self.read
---
You translated a device's message into your own data model with a tested, reusable mapping.

## What you learned

- Look at a real message before you write a mapping.
- Keep the envelope (gateway, MQTT) out of the mapping: decode first, map second.
- A test case is the mapping's contract. Deploy only what passes.
- Filter early in an Integration flow. A wildcard subscription sees far more than you need.

## Clean up

Switch `bootcampPostingMapper` off when you finish. It runs for every factory message.

## Go further

- Store the records in a data model of your own instead of only recording them.
- Feed the record to `bootcampErpPushConfirmation` from course 3.
