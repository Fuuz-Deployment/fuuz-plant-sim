---
course: notify
number: 8
courseTitle: Event-driven notifications
summary: Notify people the moment the cheese plant raises an alarm, and again when it clears, with a notification channel, a recipient and an Integration flow on the PLC's alarm text.
sims: [enip-cheese]
packages: [Plant Sim Cheese Plant]
prereqs: [gateway.online, pkg.cheese, device.cheese]
title: What you will build
minutes: 3
check: self.read
---
An alarm nobody sees is not an alarm. In this course the cheese plant's PLC raises an alarm, and Fuuz tells the
right people within seconds, then tells them again when it clears.

| Record | What it is |
|---|---|
| Notification channel `bootcampCheeseAlarms` | "Bootcamp Cheese Plant Alarms": who hears about these alarms, and how |
| Recipient `Bootcamp: <your name>` | You, on that channel |
| Integration flow `bootcampAlarmNotifier` | On every change of the PLC's alarm text: notify, then record it |

The flow is **event driven**: it does not poll. The gateway watches the tag `Plant.AlarmText` (subscription
`sims.simsCheeseLogix.alarm_text`) and sends each change to Fuuz, which runs the flow once per change.

The PLC shows `No active alarms` when everything is fine, or the text of the most severe active alarm.
