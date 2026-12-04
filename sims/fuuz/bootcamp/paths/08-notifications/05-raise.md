---
title: Raise an alarm
minutes: 4
screenshot: shots/08-notifications/05-raise.png
shot:
  show: 'This step in the course viewer with Check my work passed ("Notified: Receiving pump fault at ..."); the cheese plant simulator''s Alarms page below it with RCV_PUMP_FAULT active.'
  highlight: The passed check and the active alarm.
check: notify.sent
---
## Steps

1. Open the cheese plant simulator at `http://localhost:7092` and go to **Alarms**.
2. Raise **Receiving pump fault** (`RCV_PUMP_FAULT`).
3. Wait a few seconds, then click **Check my work**. It passes once the flow has sent the notification and recorded
   it.
4. Open the bell in the header. The notification "Cheese plant alarm: Receiving pump fault" shows there when your
   user receives the channel's notifications.

## You should see

**Passed**: "Notified: Receiving pump fault at ..."

## If it does not work

- Nothing arrives: open the flow log of `bootcampAlarmNotifier`. No runs: watch `sims.simsCheeseLogix.alarm_text` in
  Event Explorer while you raise the alarm. Runs with an error: read the failing node's output.
- The notification arrives but the check fails: the Record node did not run. Check it comes after Notify.
- The check passes but the bell stays empty: the flow did send the notification. Check the channel's recipient
  includes your user or role. On some tenants the bell does not show channel notifications; the check is the proof.
