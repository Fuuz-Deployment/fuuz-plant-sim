---
title: Create the notification channel
minutes: 4
page: notificationChannels
deepLink: /system/internetOfThings/notificationChannels
routeConfirmed: true
screenshot: shots/08-notifications/02-channel.png
shot:
  show: New notification channel form with id bootcampCheeseAlarms, name Bootcamp Cheese Plant Alarms, Send email off.
  highlight: The id and name fields.
check: notify.channel
---
A channel is a topic people subscribe to. Flows send to the channel, never to a person, so you can change who is
told without touching a flow.

## Steps

1. Click **Open Notification Channels**, then **New**.
2. Fill in the values in **Name it exactly**.
3. Leave e-mail off for this course: notifications show in Fuuz (the bell in the header).
4. Save.
5. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Notification channel | Id | `bootcampCheeseAlarms` |
| Notification channel | Name | `Bootcamp Cheese Plant Alarms` |
| Notification channel | Send email | `Off` |

## You should see

**Passed**: "Channel Bootcamp Cheese Plant Alarms exists."
