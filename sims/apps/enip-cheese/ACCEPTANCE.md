# enip-cheese acceptance

Run against the container (`plant-sims-enip-cheese-1`: 172.30.0.92:44818 on plant-floor, host
TCP 44892, UI http://localhost:7092) or `node src/main.mjs`. Tick each line; note the client
version and anything that differs. The protocol checks of [enip-logix](../enip-logix/ACCEPTANCE.md)
apply unchanged (same server); this list covers the plant.

## Automated (npm test, every run)
- [x] st-ethernet-ip 2.7.5: identity 1756-L85E/B 35.11, tag list (UDT + program tags), every row
      of the README Fuuz table read with its tag / type / scope and equal to the core, writes
      (REAL set point, HMI DINT command), read-only values restored by the logic, major fault
- [x] pycomm3 1.2.16 (sims/.venv-test or SIMS_PYTHON): info (code 168, name CHEESE_PLANT), every
      Fuuz point incl. STRING text and `Program:Reception.RawMilk_L`, a write
- [x] Behaviour at high time factor: a full vat batch Filling → … → Idle, pH and milling pH,
      HTST steam fault (limit alarm + divert + clear), antibiotic reject, slow starter
      (VAT_SLOW_ACID), vat 3 agitator hold / resume, ripening room limit alarm trip + clear,
      random MTBF equipment fault, HMI StopFills / FaultReset, PROGRAM mode freeze
- [x] Preset regenerates identically and validates

## Real clients (manual)
- [ ] pylogix `PLC('127.0.0.1')`, `Port = 44892`: `GetTagList()` shows Bay1 … HMI and the four
      programs; `Read('Vat1.PhaseText')` returns text
- [ ] Ignition / Kepware Logix driver, path `1,0`: browse the UDTs, subscribe to `Vat1.pH`,
      `HTST.HoldTemp`; values move once per second
- [ ] Studio 5000 is not a target (no program upload)

## Fuuz gateway (ethernetIpPlc)
- [ ] Device: host `172.30.0.92`, port 44818, slot 0 (gateway on plant-floor)
- [ ] Add the 18 subscriptions of README "## Fuuz subscriptions" (`RawMilk_L` with scope
      `Reception`); every point shows a value, STRING points show text
- [ ] `Vat1.Phase` / `PhaseText` / `BatchID` progress through a batch (time factor 60 in the UI
      makes a make ~3.5 min)
- [ ] Run `htst-steam-fault`: `HTST.StateText` = Diverted, `HTST.FDVForward` false,
      `Plant.AlarmCode` 12001 / 2101, then back to normal within ~5 min
- [ ] Run `ripening-refrigeration` at time factor 60: `Room2.Temp` passes 13 °C; (Room1 face
      point unchanged)
- [ ] Run `antibiotic-positive`: `Plant.AlarmText` shows the beta-lactam reject
- [ ] Power off / on and `network-flap` style device faults: the gateway reconnects by itself
