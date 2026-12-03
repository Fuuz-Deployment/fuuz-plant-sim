---
title: Schedule it every minute
minutes: 5
page: dataFlowSchedules
deepLink: /system/orchestration/dataFlowSchedulesEditor
routeConfirmed: true
screenshot: shots/02-calculate-oee/06-schedule.png
shot:
  show: The new data flow schedule form with name bootcampOeeEveryMinute, data flow bootcampOeeCalculator and Active on.
  highlight: The Name, Active and Data Flow fields.
check: oee.schedule
---
A data flow schedule runs a System flow at a fixed interval in the cloud. Use it for anything that should happen on
the clock: a shift report, a sync, a KPI.

## Steps

1. Click **Open Data Flow Schedules**, then **+** under **Schedules**.
2. Name it `bootcampOeeEveryMinute`, pick the data flow `bootcampOeeCalculator`, leave **Active** on, and click **+**.
3. Click the magnifier in the new schedule's row, then **+** under **Schedule Frequencies**.
4. Name the frequency `Every 1 minute`, pick the schedule type **Cron**, enter the schedule `* * * * *` (every minute),
   leave **Active** on, and click **+**.
5. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow schedule | Name | `bootcampOeeEveryMinute` |
| Schedule frequency | Name | `Every 1 minute` |
| Schedule frequency | Schedule (Cron) | `* * * * *` |

## You should see

**Passed**: "bootcampOeeEveryMinute runs bootcampOeeCalculator."

## If it does not work

- **has an active schedule named ...**: rename that schedule `bootcampOeeEveryMinute`.
- The flow does not run every minute: check that the frequency is **Active** and its schedule is `* * * * *`.
