---
title: Capture a real message
minutes: 6
page: eventExplorer
deepLink: /system/orchestration/eventExplorer
routeConfirmed: true
screenshot: shots/06-data-mapping/02-sample.png
shot:
  show: 'Event Explorer, Device Subscriptions, source acme/detroit/# (subscription simsMqttFactory) paused on a message from acme/detroit/assembly/line1/asm-01/PostProduction, shown under Current.'
  highlight: The topic and the context object of the PostProduction message.
check: mapping.sample
---
Never write a mapping from documentation alone. Look at a real message first: field names, types (is Quantity a
number or text?), and the envelope the gateway wraps around it.

## Steps

1. Click **Open Event Explorer**. Expand **Device Subscriptions** and click the source `acme/detroit/#` (device
   "sims: MQTT factory", subscription `simsMqttFactory`; the flow designer lists it as `sims.simsMqttFactory.uns`).
   Event Explorer starts listening. The source carries every topic under `acme/detroit/`, about a hundred messages
   every ten seconds, and **History** keeps only the last 10.
2. Watch the source row for `asm-01/PostProduction`, then click its pause button. A cell posts every 50 parts, so a
   message comes every few minutes. To get one sooner, open the factory UI (`http://localhost:7051`), page
   **Production Posting**, and lower **Every N** to 5 parts. Put it back to 50 when you finish the course.
3. If **Current** is not the PostProduction message, click it in **History**. Note the envelope: the MQTT `topic`,
   the payload as `message` (base64 text) and `parsedValue` (the decoded JSON, with `context` inside).
4. Copy the message to a text file. You use it in step 4.
5. Click **Check my work**, then check **Mark as done**.
