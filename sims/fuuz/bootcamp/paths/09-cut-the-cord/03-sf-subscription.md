---
title: Create the store-and-forward subscription
minutes: 6
page: deviceSubscriptions
deepLink: /system/internetOfThings/devices/simsMesOpcua?component=DeviceSubscriptionNestedTable
routeConfirmed: true
screenshot: shots/09-cut-the-cord/03-sf-subscription.png
shot:
  show: New device subscription form with id bootcamp.simsMesOpcua.MesTimeBuffered, device simsMesOpcua on plant-sim-gateway, type Node Values, the configuration JSON with storeAndForward true, update frequency 1.
  highlight: The configuration field with storeAndForward.
check: cord.subscription
---
## Steps

1. Click **Open Device Subscriptions**. It opens the **Subscriptions** tab of the device `simsMesOpcua`. Click **Create**.
2. Fill in the values in **Name it exactly**. For **Device Gateway Device**, pick `plant-sim-gateway.simsMesOpcua` (the device on `plant-sim-gateway`).
3. Paste the configuration JSON as is. The two settings that matter:
   - `storeAndForward: true` buffers values on the gateway while the cloud is unreachable.
   - `continuousValues: true` sends every reading, not only changes. The clock changes every second anyway; this
     makes the rule explicit.
4. Save.
5. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Device subscription | Id | `bootcamp.simsMesOpcua.MesTimeBuffered` |
| Device subscription | Name | `bootcampMesTimeBuffered` |
| Device subscription | Device | `simsMesOpcua` |
| Device subscription | Type | `Node Values` |
| Device subscription | Configuration | `{ "nodes": ["ns=1;s=MES/Info/MesTime"], "storeAndForward": true, "continuousValues": true }` |
| Device subscription | Update frequency (seconds) | `1` |

## You should see

**Passed**: "Store and forward is on, one value a second."

## If it does not work

- **store and forward is off**: the configuration lacks `"storeAndForward": true`, or the form has its own switch
  for it that is off. Turn it on either way.
