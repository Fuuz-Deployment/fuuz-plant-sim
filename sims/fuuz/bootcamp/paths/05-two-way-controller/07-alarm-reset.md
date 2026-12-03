---
title: Reset an alarm from Fuuz
minutes: 8
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/05-two-way-controller/07-alarm-reset.png
shot:
  show: bootcampPlcResetAlarms output with before 120 and after 0; the simulator's Alarms page beside it with Infeed conveyor jam cleared.
  highlight: before and after in the output.
check: controller.reset
---
`HMI_Reset` is a push button in the PLC program. Writing 1 clears and acknowledges the non-safety alarms, and the
PLC sets it back to 0 by itself a moment later. Your flow reads the alarm code, presses the button, and reads the
code again.

## Steps

1. Create the System flow `bootcampPlcResetAlarms` (values in **Name it exactly**): **Request** → **Transform** →
   **Execute Flow** (`bootcampRecord`, payload `$`) → **Response**.
2. Transform, name `Reset`:

   ```
   (
     $dev := "simsLogixL83e";
     $code := function() { $append([], $executeDeviceFunction({ "deviceId": $dev, "functionId": "plcReadTags", "functionTimeoutSeconds": 5,
       "request": [{ "tag": "AlarmCode", "type": "DINT" }] }).response)[0].tagValue };
     $before := $code();
     $w := $executeDeviceFunction({ "deviceId": $dev, "functionId": "plcWriteTag", "functionTimeoutSeconds": 5,
       "request": { "tag": "HMI_Reset", "type": "BOOL", "value": true } });
     $first := $code();
     $after := $first = 0 ? 0 : $code();
     { "course": "controller", "kind": "plcReset", "ok": ($w.error = null or $not($exists($w.error))), "data": { "before": $before, "after": $after, "error": $w.error } }
   )
   ```

3. Save, then Deploy.
4. In the simulator, open **Alarms** and raise **Infeed conveyor jam**. The line stops and `AlarmCode` is 120.
5. Run `bootcampPlcResetAlarms` with `{}`. The output shows `before` 120 and `after` 0. The line starts again.
6. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampPlcResetAlarms` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "AlarmCode 120 was reset to 0 from Fuuz."

## If it does not work

- **no alarm was active (before = 0)**: raise the alarm first, then run the flow.
- **still active after the reset**: you raised a safety alarm (E-stop or guard door). Clear it in the simulator,
  raise the infeed jam instead.
