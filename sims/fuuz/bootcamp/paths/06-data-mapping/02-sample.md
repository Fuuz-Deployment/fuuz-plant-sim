---
title: Capture a real message
minutes: 6
page: eventExplorer
deepLink: /system/internetOfThings/eventExplorer
routeConfirmed: false
screenshot: shots/06-data-mapping/02-sample.png
shot:
  show: Event Explorer on sims.simsMqttFactory.uns with a message from acme/detroit/assembly/line1/asm-01/PostProduction expanded.
  highlight: The topic and the context object of the PostProduction message.
check: mapping.sample
---
Never write a mapping from documentation alone. Look at a real message first: field names, types (is Quantity a
number or text?), and the envelope the gateway wraps around it.

## Steps

1. Click **Open Event Explorer**. Pick the subscription `sims.simsMqttFactory.uns`. It carries every topic under
   `acme/detroit/`, about a hundred messages a few seconds apart.
2. Filter on `PostProduction`. A cell posts every 50 parts, so a message comes every few minutes. To get one sooner,
   open the factory UI (`http://localhost:7051`), page **Production Posting**, and lower **Every N** to 5 parts.
   Put it back to 50 when you finish the course.
3. Expand the message. Note the envelope: the MQTT `topic`, and the payload as `message` (text) or `parsedValue`.
4. Copy the message to a text file. You use it in step 4.
5. Click **Check my work**, then check **Mark as done**.
