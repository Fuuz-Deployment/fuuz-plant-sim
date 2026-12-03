---
title: Raise an alarm
minutes: 4
screenshot: shots/08-notifications/05-raise.png
shot:
  show: Fuuz header with the notification bell open, showing the Cheese plant alarm for Receiving pump fault; the cheese plant simulator's Alarms page beside it with the alarm active.
  highlight: The notification in the bell menu.
check: notify.sent
---
## Steps

1. Open the cheese plant simulator at `http://localhost:7092` and go to **Alarms**.
2. Raise **Receiving pump fault** (`RCV_PUMP_FAULT`).
3. In Fuuz, open the bell in the header. Within a few seconds: "Cheese plant alarm: Receiving pump fault".
4. Click **Check my work**.

## You should see

**Passed**: "Notified: Receiving pump fault at ..."

## If it does not work

- Nothing arrives: open the flow log of `bootcampAlarmNotifier`. No runs: watch `sims.simsCheeseLogix.alarm_text` in
  Event Explorer while you raise the alarm. Runs with an error: read the failing node's output.
- The notification arrives but the check fails: the Record node did not run. Check it comes after Notify.
