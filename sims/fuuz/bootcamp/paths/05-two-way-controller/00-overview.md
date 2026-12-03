---
course: controller
number: 5
courseTitle: Two-way controller
summary: Read a ControlLogix packaging line's speed, state and alarm, write a new speed set point and read it back, and reset an alarm from Fuuz.
sims: [enip-logix]
packages: [Plant Sim ControlLogix EtherNet-IP]
prereqs: [gateway.online, pkg.logix, device.logix, controller.reachable]
title: What you will build
minutes: 3
check: self.read
---
Reading a PLC is safe. Writing to one changes how a machine runs. This course does both, the way you would in a
plant: check the input, write, read back, and record what happened.

The ControlLogix simulator runs a packaging line on EtherNet/IP. The Plant Sim ControlLogix package installs the
device `simsLogixL83e` (driver EtherNet/IP) on the gateway. You use three device functions:

| Function | Request | Answer |
|---|---|---|
| `plcReadTags` | `[ { "tag": "Line.Speed", "type": "REAL" }, ... ]` | `[ { "tagName", "tagValue" }, ... ]` |
| `plcWriteTag` | `{ "tag": "Line.SpeedSP", "type": "REAL", "value": 300 }` | the write result |
| `plcStatus` | `{}` | the connection status |

You build three System flows:

| Flow | What it does |
|---|---|
| `bootcampPlcRead` | Reads speed, set point, state and alarm code |
| `bootcampPlcWriteSetpoint` | Checks the requested speed is 0 to 400, writes `Line.SpeedSP`, reads it back |
| `bootcampPlcResetAlarms` | Reads `AlarmCode`, pulses `HMI_Reset`, reads `AlarmCode` again |

> Warning: On real equipment, a write from software can start or speed up a machine with people near it. Agree on
> which tags software may write, limit the values in the flow, and log every write. This course does all three.
