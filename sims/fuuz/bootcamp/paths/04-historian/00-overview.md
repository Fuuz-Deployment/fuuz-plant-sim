---
course: historian
number: 4
courseTitle: On-premise historian
summary: Read a silo level trend from the plant historian on the plant network, then stream a live value from the food plant back into the historian under a new tag.
sims: [historian, opcua-food-plant]
packages: [Plant Sim Historian, Plant Sim OPC UA Food Plant]
prereqs: [gateway.online, pkg.historian, device.historian, historian.reachable, pkg.foodPlant]
title: What you will build
minutes: 3
check: self.read
---
Many plants keep years of process data in an on-premise historian. It sits on the plant network, not on the
internet. Fuuz reaches it through the gateway, the same way it reaches a PLC.

The plant historian simulator is a QuestDB database with four days of history for three plants. The Plant Sim
Historian package installs the HTTP Client device `simsHistorian` (at `http://172.30.0.124:9000`) and flows that
query and write it.

You build two flows:

| You build | Type | What it does |
|---|---|---|
| `bootcampHistorianTrend` | System | Reads the last hour of `SILO01.Level` at site `DETROIT`, records count, min and max |
| `bootcampHistorianWriteback` | Integration | On every new silo level from the food plant, writes it to the historian as `SILO01.LevelFromFuuz` |

The first is the classic read: Fuuz shows history it does not own. The second is the reverse: values Fuuz receives
or calculates go into the plant's historian, where the plant's own tools see them.
