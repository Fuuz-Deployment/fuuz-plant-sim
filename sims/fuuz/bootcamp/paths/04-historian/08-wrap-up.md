---
title: Wrap-up
minutes: 2
check: self.read
---
You read from and wrote to a historian that never leaves the plant network.

## What you learned

- An on-premise system is just another device behind the gateway. HTTP Client reaches any REST API the gateway can.
- Reuse the package's flows (`simsHistorianHistory`, `simsHistorianWrite`) instead of writing SQL in every flow.
- An Integration flow runs once per subscription value. Keep it short.
- Write under your own tag name and mark the source, so nobody confuses your values with the plant's.

## Clean up

Switch `bootcampHistorianWriteback` off when you finish. It writes a row for every silo level.

## Go further

- Write a calculated value instead of a copy, such as the OEE from course 2.
- Read alarm history with `simsHistorianEvents` and count alarms per asset.
