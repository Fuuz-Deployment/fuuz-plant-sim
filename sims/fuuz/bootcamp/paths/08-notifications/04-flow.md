---
title: Build the notifier flow
minutes: 12
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
screenshot: shots/08-notifications/04-flow.png
shot:
  show: Flow designer for bootcampAlarmNotifier (Integration) with Device Subscription on sims.simsCheeseLogix.alarm_text, Transform "Alarm", Set Context "Keep alarm", Send Notification "Notify" and Execute Flow "Record".
  highlight: The Send Notification node's channel and subject.
check: notify.flow
---
## Steps

1. Create the flow `bootcampAlarmNotifier` with type **Integration** (values in **Name it exactly**).
2. **Device Subscription** node: gateway `plant-sim-gateway`, device `simsCheeseLogix`, subscription
   `sims.simsCheeseLogix.alarm_text`.
3. **Transform**, name `Alarm`:

   ```
   (
     $raw := $exists(value) ? value : $;
     $t := $type($raw) = "object" ? ($exists($raw.value) ? $raw.value : $raw.tagValue) : $raw;
     $text := $exists($t) ? $trim($string($t)) : "";
     { "alarm": $text, "active": $text != "" and $text != "No active alarms" }
   )
   ```

4. **Set Context**, name `Keep alarm`: `{ "alarm": $ }`.
5. **Send Notification**, name `Notify`: channel `bootcampCheeseAlarms`. Subject:

   ```
   $state.context.alarm.active ? "Cheese plant alarm: " & $state.context.alarm.alarm : "Cheese plant: all clear"
   ```

   Message:

   ```
   "Plant.AlarmText is now: " & $state.context.alarm.alarm
   ```

6. **Execute Flow**, name `Record`: flow `bootcampRecord`, payload:

   ```
   { "course": "notify", "kind": "alarmNotified", "ok": true, "data": $state.context.alarm }
   ```

7. Connect them in order. Save, Deploy, and switch **Active** on.
8. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampAlarmNotifier` |
| Data flow | Type | `Integration` |
| Data flow | Module | `Bootcamp 301` |

## Why record after notifying

Fuuz keeps no history of sent notifications that a flow can query. The Record node leaves the trace the course
checks, and in a real plant it is your audit log.

## You should see

**Passed**: "bootcampAlarmNotifier is deployed and active."
