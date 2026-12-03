---
course: mapping
number: 6
courseTitle: Data mapping
summary: Turn the MQTT factory's PostProduction messages into clean production records with a tested, deployed data mapping, and run it on every message.
sims: [mqtt-factory]
packages: [Plant Sim MQTT Factory]
prereqs: [gateway.online, pkg.mqtt, device.mqtt]
title: What you will build
minutes: 3
check: self.read
---
Equipment speaks its own dialect. The MQTT factory's assembly cells post production like this:

```
{ "type": "PostProduction", "posting": "ASM01_Label", "seq": 12, "timestamp": "2026-12-03T14:05:00.000Z",
  "context": { "Quantity": 50, "Cases": 5, "PartNumber": "BRK-4410-A", "WorkOrder": "WO-260412", "Station": "ASM-01", "TotalCount": 600 } }
```

Your MES, ERP or data model wants a production record in its own terms:

```
{ "site": "DETROIT", "workOrder": "WO-260412", "partNumber": "BRK-4410-A", "quantity": 50, "station": "ASM-01", "postedAt": "2026-12-03T14:05:00.000Z" }
```

A **data mapping** is a named, versioned translation from one to the other, with test cases. You write it once,
test it, deploy it, and every flow that needs the translation uses it.

You build:

| Record | What it is |
|---|---|
| Data mapping `bootcampPostingToProductionRecord` | PostProduction message to production record |
| Test case `asmZeroOneSample` | The sample message above and the record it must produce |
| Integration flow `bootcampPostingMapper` | On every MQTT message, keeps the PostProduction ones, maps them, records them |
