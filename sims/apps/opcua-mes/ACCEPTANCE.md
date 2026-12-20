# opcua-mes acceptance

Run on the host with the simulator on (the fuuz-sim app, or `npm start` with `install/sim.json`'s environment). Tick
each line and note the client version. Nothing here writes to a Fuuz tenant unless you choose to
create the device and subscriptions yourself.

## Automated (`npm test`, node-opcua client) — passing 2026-11-28
- [x] Namespace array is base, `urn:plant-sims:opcua-mes`, ISA-95 Job Control V2, Machinery Jobs
- [x] BuildInfo, MaxDownloadableJobOrders 20, EquipmentID, seeded JobOrderList with a Running job
- [x] Every JobOrderControl method, valid and invalid: OK 1, unknown id 2, invalid state 8, unable 16, invalid request 2^32, unknown material / work center 2^33
- [x] The server moves AllowedToStart → Running when the work center is free
- [x] Pause → Interrupted.Suspended, Resume, Stop → Ended.Completed, Clear, Cancel, RevokeStart
- [x] RequestJobResponseByJobOrderID / ByJobOrderState (and their error ReturnStatus)
- [x] A job runs to completion under time acceleration: produced lot, consumed lots, quality results, mirror slot at 100 %
- [x] MesJobOrderStatusEventType events with JobState on the Server object
- [x] Dispatch path: JSON Store / Abort, Start by id, bad JSON, unknown id, the UI's write, Seq
- [x] Database offline: BadResourceUnavailable, methods 16 + 2^35, Info stays readable
- [x] ServiceFault on protocol errors, latency on reads, the client listed with its requests
- [x] Rename visible in GetEndpoints and MES/Info/SystemName; published-port URL advertised
- [x] Power off closes the port; power on restores the same address space and jobs
- [ ] asyncua (Python) client: skipped on this machine (asyncua not installed). `pip install asyncua` and rerun `npm test`.

## By hand
### UaExpert
- [ ] Connect to `opc.tcp://localhost:4842/UA/MES` (None / None, anonymous); no endpoint-URL or certificate warnings that block the connection
- [ ] Browse Objects › JobManagement › JobOrderControl; read JobOrderList (structures decode)
- [ ] Call Store with the structure editor (ISA95JobOrderDataType), then Start; ReturnStatus 1
- [ ] Event view on Server: MesJobOrderStatusEventType events with JobState
- [ ] Security `all` (Protocol settings): Basic256Sha256 SignAndEncrypt connects after trusting the certificate

### Fuuz gateway (the acceptance target)
- [ ] The gateway (in Docker) connects over OPC UA to `opc.tcp://host.docker.internal:4842/UA/MES`
- [ ] Device subscriptions on `MES/WorkCenters/WC-FILL01/QtyGood`, `…/OEE`, `MES/JobOrders/Slot01/State` deliver changes
- [ ] 300+ subscriptions at once (one session each): all deliver (server allows 2000 sessions)
- [ ] Write to `MES/Dispatch/Request` from a Fuuz flow → `Dispatch/ReturnStatus` = 1 and the job appears in a slot
- [ ] Method call to `JobOrderControl-Start` (if the driver supports method calls): record yes / no
- [ ] Event subscription (if supported): record yes / no
- [ ] Structured values (JobOrderList): record whether the driver decodes them
- [ ] Database outage scenario: the gateway shows bad quality, not the last value
- [ ] Network flap scenario: the gateway reconnects and resumes delivery

### Other clients (optional)
- [ ] Kepware OPC UA Client driver: browse and import `MES/…` tags
- [ ] Ignition OPC UA connection: browse `MES/…`; call Store from a script
