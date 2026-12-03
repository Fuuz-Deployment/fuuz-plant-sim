---
title: Schedule it every minute
minutes: 5
page: dataFlowSchedules
deepLink: /system/orchestration/dataFlowSchedulesEditor
routeConfirmed: true
screenshot: shots/02-calculate-oee/06-schedule.png
shot:
  show: New data flow schedule form with name bootcampOeeEveryMinute, flow bootcampOeeCalculator, frequency every 1 minute, Active on.
  highlight: The frequency field and the Active switch.
check: oee.schedule
---
A data flow schedule runs a System flow at a fixed interval in the cloud. Use it for anything that should happen on
the clock: a shift report, a sync, a KPI.

## Steps

1. Click **Open Data Flow Schedules**, then **New**.
2. Fill in the values in **Name it exactly**. Pick the flow `bootcampOeeCalculator`.
3. Switch **Active** on. Save.
4. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow schedule | Name | `bootcampOeeEveryMinute` |
| Data flow schedule | Frequency | `Every 1 minute` |

## You should see

**Passed**: "bootcampOeeEveryMinute runs bootcampOeeCalculator."

## If it does not work

- **has an active schedule named ...**: rename that schedule `bootcampOeeEveryMinute`.
- The form asks for a cron expression instead of a frequency: use `* * * * *` (every minute).
