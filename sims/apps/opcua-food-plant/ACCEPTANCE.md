# Acceptance: opcua-food-plant against real clients

Run on the host after `docker compose -f apps/opcua-food-plant/docker-compose.yml up -d --build`
(from `sims/`). Tick each line and note the client version. Nothing here writes to a Fuuz tenant
unless you choose to create device subscriptions there.

## A. UaExpert (Unified Automation), from the PC
- [ ] Add server `opc.tcp://localhost:4841/UA/FoodPlant`, None / Anonymous: connects without a
      hostname or endpoint warning (the server advertises the port-mapped URL).
- [ ] Address space: `Objects/ENT-ACME/SITE-DETROIT/…` areas, `Alarms`, `Objects/PackMLObjects` with
      FILLER01, CAPPER01, CASEPACKER01, PALLETIZER01.
- [ ] Data Access view: `HTST01/HoldTubeTemp` changes about once a second, StatusCode Good,
      SourceTimestamp current; `EURange` / `EngineeringUnits` shown.
- [ ] Write `FILLER01/Mirror/MachSpeed` = 250: accepted, Config UI shows 250. Write `HoldTubeTemp`:
      `BadNotWritable`.
- [ ] Call `PackMLObjects/FILLER01/BaseStateMachine/MachineState/ExecuteState/Hold`: CurrentState
      becomes Held, the mirror `StateCurrent` = 11. `Unhold` returns it to Execute. `Start` while in
      Execute returns `BadInvalidState`.
- [ ] Read `Admin/ProdProcessedCount`: UaExpert decodes the PackMLCountDataType array.
- [ ] Event view on Server: run scenario **Pasteurizer divert** in the Config UI; an alarm for
      `HTST_HoldTubeTemp_lo` and `HTST_Divert_discrete` arrives with Severity 900 / 950 and SourceName
      AREA-PROCESS. Acknowledge it in UaExpert: Config UI → Alarms shows it acked.
- [ ] Settings → Security = all, Save: the server restarts; reconnect with Basic256Sha256
      SignAndEncrypt (trust the server certificate in UaExpert); a user name / password set in
      Settings is accepted, a wrong one gives `BadUserAccessDenied`.

## B. Fuuz gateway (plant-floor network)
Prerequisite: the gateway container joined `plant-floor` (sims/README.md § Run in Docker).
- [ ] Device with driver *OPC UA client*, URL `opc.tcp://opcua-food-plant:4840/UA/FoodPlant`
      (or `opc.tcp://172.30.0.11:4840/UA/FoodPlant`), Security None, Anonymous: connects.
- [ ] Browse / tag import lists the tree under ENT-ACME.
- [ ] Device subscriptions (node values) on 20+ tags across areas all deliver; Config UI → Clients
      shows one OPC UA session per subscription (the gateway's known behaviour) and no refusals.
- [ ] Write through the gateway to `FILLER01/Mirror/CommandRequest` = 4 (Hold) and 5 (Unhold):
      the filler follows (Config UI → Log shows the writes).
- [ ] Record whether the driver can: call methods (PackML Hold), subscribe to events (A&C), read the
      PackMLCountDataType structure, read arrays. These answer PLAN § 8 question 2.
- [ ] Faults: Comm loss for 30 s → gateway shows the device disconnected, then reconnects by itself;
      Latency 1500 ms → values arrive late but keep coming; Power off → disconnected until power on.
- [ ] Rename the device in the Config UI → the gateway reconnects after the restart and keeps
      delivering (node ids do not change with the name).

## C. Optional: Kepware / Ignition (if licensed)
- [ ] Kepware OPC UA Client channel, import: scalar tags import; note which (structures) are refused.
- [ ] Ignition OPC UA connection: browse and subscribe; A&C is not expected (Ignition does not
      consume external A&C, PROTOCOL.md § 5); the `Alarms/<name>/Active` mirror is the path.

## Results
| Date | Client and version | Section | Result / notes |
|---|---|---|---|
| | | | |
