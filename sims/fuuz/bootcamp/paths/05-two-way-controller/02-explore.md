---
title: Find the line tags
minutes: 4
check: controller.explored
---
## Steps

1. Open the ControlLogix simulator at `http://localhost:7031` and go to its **Tags** page.
2. Filter on `Line`. Find these tags:

   | Tag | Type | Meaning |
   |---|---|---|
   | `Line.Speed` | REAL | Actual speed, bottles per minute (bpm) |
   | `Line.SpeedSP` | REAL | Speed set point, 0 to 400 bpm, normally 240. Writable |
   | `Line.State` | DINT | Line state number |
   | `AlarmCode` | DINT | Code of the most severe active alarm, 0 when none |
   | `HMI_Reset` | BOOL | Fault reset push button. Writable. Drops back to 0 by itself |

3. Open the **Alarms** page. Note the alarm **Infeed conveyor jam** (code 120). Safety alarms (E-stop, guard door)
   cannot be reset remotely.
4. Click **Check my work**, then check **Mark as done**.
