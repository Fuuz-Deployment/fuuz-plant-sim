---
title: Build the read flow
minutes: 8
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: true
screenshot: shots/05-two-way-controller/03-read-flow.png
shot:
  show: Flow designer for bootcampPlcRead with Request, Transform "Read tags", Execute Flow "Record" and Response; the Transform expression visible.
  highlight: The plcReadTags call in the expression.
check: controller.readFlow
---
## Steps

1. Create the System flow `bootcampPlcRead` (values in **Name it exactly**).
2. Add and connect: **Request** → **Transform** → **Execute Flow** → **Response**.
3. Transform, name `Read tags`:

   ```
   (
     $tags := [
       { "tag": "Line.Speed", "type": "REAL" }, { "tag": "Line.SpeedSP", "type": "REAL" },
       { "tag": "Line.State", "type": "DINT" }, { "tag": "AlarmCode", "type": "DINT" }
     ];
     $r := $executeDeviceFunction({ "deviceId": "simsLogixL83e", "functionId": "plcReadTags", "functionTimeoutSeconds": 5, "request": $tags });
     $rows := $exists($r.error) ? [] : $append([], $r.response);
     $v := function($name) { $rows[tagName = $name][0].tagValue };
     {
       "course": "controller", "kind": "plcRead", "ok": ($r.error = null or $not($exists($r.error))),
       "data": { "speed": $v("Line.Speed"), "speedSetpoint": $v("Line.SpeedSP"), "state": $v("Line.State"), "alarmCode": $v("AlarmCode"), "error": $r.error }
     }
   )
   ```

4. Execute Flow, name `Record`: flow `bootcampRecord`, payload `$`.
5. Save, then Deploy.
6. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data flow | Name | `bootcampPlcRead` |
| Data flow | Type | `System` |
| Data flow | Module | `Bootcamp 301` |

## You should see

**Passed**: "bootcampPlcRead is deployed."
