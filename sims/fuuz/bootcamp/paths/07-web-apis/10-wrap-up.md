---
title: Wrap-up
minutes: 2
check: self.read
---
You called a web API from the cloud and another from the plant network.

## What you learned

- Cloud APIs: a Connection and the HTTP node. The cloud makes the call.
- Plant-network APIs: an HTTP Client device and `HTTPRequest`. The gateway makes the call.
- Name a connection or a device once; flows refer to it by name.
- A keyless API is the easiest start, but production APIs need keys. Keep keys in the connection or the device, never
  in a flow.

## Go further

- Store the outdoor temperature next to the cold room temperature from the food plant and compare them.
- Call another endpoint of the MES REST API, such as `/api/alarms`, and record the active alarms.
