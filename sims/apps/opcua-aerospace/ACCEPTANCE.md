# Acceptance: opcua-aerospace against real clients

Run on the host after `docker compose -p plant-sims -f apps/opcua-aerospace/docker-compose.yml up -d --build`
(from `sims/`). Tick each line and note the client version. Nothing here writes to a Fuuz tenant
unless you choose to create device subscriptions there.

## A. UaExpert (Unified Automation), from the PC
- [ ] Add server `opc.tcp://localhost:4891/UA/Aerospace`, None / Anonymous: it connects without a
      hostname or endpoint warning (the server advertises the port-mapped URL).
- [ ] Address space: `Objects/ENT-ACME/SITE-WICHITA/` has AREA-COMPOSITES, AREA-MACHINING, AREA-QUALITY,
      AREA-ASSEMBLY, AREA-OPS, AREA-UTILITIES and `Alarms`. The NodeId attribute of
      `AREA-COMPOSITES/LINE-CURE/AC01/LagTC` is `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-COMPOSITES/LINE-CURE/AC01/LagTC`.
- [ ] Data Access view: `AC01/Phase`, `PhaseText`, `AirTemp`, `LeadTC`, `LagTC`, `Pressure`, `BagVacuum`.
      Over a cycle (or with Time factor 60 on the Device page) the phases run in order: Loading,
      LeakCheck, Pressurize, Ramp1, IntermediateHold, Ramp2, CureDwell, Cooldown, Vent, Unload. Air
      temperature leads the lead TC, which leads the lag TC. Pressure is about 100 psig and vacuum drops to
      about 6 inHg after 15 psig (8552 recipe).
- [ ] `CNC01/Monitoring/Spindle1/Load` and `Production/ActiveProgram/State` change with the trim and drill
      phases. Write `Monitoring/Channel1/FeedOverride` = 80: accepted, and the cycle gets longer. Write
      `LagTC`: `BadNotWritable`.
- [ ] `AREA-OPS/LINE-TRACE/MES01`: WorkOrder, LastSerialStarted, FAIStatus, NCROpen, MRBHold and
      FirstPassYield update as parts move. Serials seen at LAY01, AC01 (PartSerials), CNC01, UT01, CMM01 and
      JIG01 are the same serials, in order.
- [ ] Event view on Server: run scenario **Autoclave 1 heater fault** while AC01 is in CureDwell. An
      `AC1_CURE_OOS` event arrives with Severity 900 and SourceName AREA-COMPOSITES, and
      `ALM01/ActiveAlarmCode` shows it. Acknowledge it in UaExpert: Config UI → Alarms shows it acked.
      At unload, `MES01/LastNCR` names the load and `MRBHold` goes up.
- [ ] Settings → Security = all, Save: the server restarts. Reconnect with Basic256Sha256
      SignAndEncrypt.

## B. Fuuz gateway (plant-floor network)
Prerequisite: the gateway container is on `plant-floor`.
- [ ] Device with driver *OPC UA client* (`opcuaClient`), URL `opc.tcp://opcua-aerospace:4840/UA/Aerospace`
      (or `opc.tcp://172.30.0.91:4840/UA/Aerospace`), Security None, Anonymous: it connects.
- [ ] Create the 18 subscriptions from README § Fuuz subscriptions, each `{ nodes: ['<node id>'] }`
      with the address column copied exactly. All 18 deliver values. Config UI → Clients shows one OPC UA
      session per subscription and no refusals.
- [ ] String points (PhaseText, WorkOrder, LastSerialStarted, ActiveAlarmText) arrive as strings, and
      Int16 / Int32 / Float points arrive as numbers.
- [ ] Run **CNC01 fixture shift**: within a few simulated hours `cmm_kc_cpk` falls below 1.33,
      `ncr_open` rises and `alarm_code` shows `CMM_KC07_CPK_LOW` (or a higher-severity alarm).
- [ ] Faults: Comm loss for 30 s → the gateway shows the device disconnected, then reconnects by itself.
      Network flap scenario → values resume after each drop.
- [ ] Rename the device in the Config UI → the gateway reconnects after the restart and keeps
      delivering (node ids do not change with the name).

## C. Optional: Kepware / Ignition
- [ ] Kepware OPC UA Client channel: tag import of `ENT-ACME/SITE-WICHITA` brings in the scalar tags.
- [ ] Ignition OPC UA connection: browse and subscribe. Use the `Alarms/<name>/Active` mirror for alarms.

## Results
| Date | Client and version | Section | Result / notes |
|---|---|---|---|
| | | | |
