---
course: oee
number: 2
courseTitle: Calculate OEE
summary: Read the mixer's availability, performance and quality from the MES over OPC UA, calculate OEE in a flow, compare it with the MES, and run it every minute on a schedule.
sims: [opcua-mes]
packages: [Plant Sim OPC UA MES]
prereqs: [gateway.online, pkg.mes, device.mes]
title: What you will build
minutes: 3
check: self.read
---
OEE (overall equipment effectiveness) is the one number most plants use to rate a machine:

**OEE = availability x performance x quality**

| Factor | Question it answers | MES node (work center WC-MIX01) |
|---|---|---|
| Availability | Of the planned time, how much did it run? | `Availability` (percent) |
| Performance | While running, how close to the ideal rate? | `Performance` (percent) |
| Quality | Of what it made, how much was good? | `Quality` (percent) |

The MES simulator publishes the three factors and its own `OEE` for the current shift over OPC UA. You will build
a **System** flow `bootcampOeeCalculator` that:

1. Reads the four nodes from the device `simsMesOpcua` in one device function call (`opcuaRead`).
2. Turns the percentages into ratios and multiplies them.
3. Records the result with the flow `bootcampRecord`, so the course can check your numbers.

Then you schedule it every minute with `bootcampOeeEveryMinute`.

## How the course checks your flows

Every flow you build in Bootcamp 301 ends with an **Execute Flow** node that calls `bootcampRecord`. It writes one
evidence row: `{ course, kind, ok, data, sourceTime }`. **Check my work** reads these rows. Your flow does the
real work; `bootcampRecord` only leaves a trace.
