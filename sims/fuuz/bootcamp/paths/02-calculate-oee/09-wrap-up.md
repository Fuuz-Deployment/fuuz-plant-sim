---
title: Wrap-up
minutes: 2
check: self.read
---
You read live values from an MES over OPC UA, calculated a KPI and put it on the clock.

## What you learned

- `$executeDeviceFunction` reads equipment from a flow, through the gateway, on demand.
- Read related values in one call, so they belong to the same moment.
- Mind the units. Percent versus ratio is the most common OEE bug.
- A schedule turns a System flow into a job. Check it keeps running.

## Clean up

Switch `bootcampOeeEveryMinute` off when you finish the course, or it keeps writing a row a minute.

## Go further

- Calculate OEE for every work center: read `MES/WorkCenters` for the list, then loop.
- Store the results in a data model of your own and chart them on a screen.
