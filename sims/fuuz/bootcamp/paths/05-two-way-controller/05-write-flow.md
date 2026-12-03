---
title: Build the set point flow
minutes: 10
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/05-two-way-controller/05-write-flow.png
shot:
  show: Flow designer for bootcampPlcWriteSetpoint with Request, If/Else "Speed in range?", on true a Transform "Write and read back", Execute Flow "Record" and Response; on false a Response "Refuse".
  highlight: The If/Else node and its condition.
check: controller.writeFlow
---
Never pass a number from a request straight to a PLC. This flow refuses anything outside 0 to 400 bpm before it
writes, then reads the set point back to prove the PLC took it.

## Steps

1. Create the System flow `bootcampPlcWriteSetpoint` (values in **Name it exactly**).
2. Add a **Request** and an **If/Else** node named `Speed in range?` with the condition:

   ```
   $type(speed) = "number" and speed >= 0 and speed <= 400
   ```

3. On the false branch, add a **Response** named `Refuse`:

   ```
   { "ok": false, "error": "speed must be a number from 0 to 400 bpm" }
   ```

4. On the true branch, add a **Transform** named `Write and read back`:

   ```
   (
     $dev := "simsLogixL83e";
     $sp := speed;
     $w := $executeDeviceFunction({ "deviceId": $dev, "functionId": "plcWriteTag", "functionTimeoutSeconds": 5,
       "request": { "tag": "Line.SpeedSP", "type": "REAL", "value": $sp } });
     $r := $executeDeviceFunction({ "deviceId": $dev, "functionId": "plcReadTags", "functionTimeoutSeconds": 5,
       "request": [{ "tag": "Line.SpeedSP", "type": "REAL" }] });
     $back := $append([], $r.response)[tagName = "Line.SpeedSP"][0].tagValue;
     {
       "course": "controller", "kind": "plcWrite", "ok": ($w.error = null or $not($exists($w.error))) and ($r.error = null or $not($exists($r.error))),
       "data": { "requested": $sp, "readBack": $back, "error": $exists($w.error) ? $w.error : $r.error }
     }
   )
   ```

5. Then an **Execute Flow** named `Record` (flow `bootcampRecord`, payload `$`) and a **Response**.
6. Save, then Deploy.
7. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampPlcWriteSetpoint` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampPlcWriteSetpoint is deployed."
