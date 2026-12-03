---
title: Wrap-up
minutes: 2
check: self.read
---
You read work from an ERP and reported production back, including the failure case.

## What you learned

- Wrap the ERP's protocol (logon, tokens, OData) in reusable flows, and build business flows on top of them.
- **Execute Flow** composes flows. Normalize what it hands on (`$exists(data) ? data : $`).
- Record failures, not only successes. An unrecorded failed push is lost production.

## Go further

- Combine the courses: post a confirmation from the MQTT factory's PostProduction messages (course 6) instead of by
  hand.
- Add a retry: if `ok` is false and the error is not about the order, wait and push again.
