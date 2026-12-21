# s7-siemens: acceptance checklist

Run on the host with the simulator on (the fuuz-sim app runs both: the 1516 on S7comm 102, OPC UA 4941, UI 7041,
and the 1215C on S7comm 10242, OPC UA 4942, UI 7042). Record
pass / fail and any difference from a real CPU. The Fuuz gateway runs in Docker and reaches them at
`host.docker.internal`.

## Fuuz gateway (S7 connector)
- [ ] Gateway connects to host.docker.internal:102, rack 0, slot 1. The UI's Clients tab shows it with TSAP, connection type and PDU.
- [ ] Same with slot 0. Slot 2 is refused (Log: "COTP CR refused").
- [ ] Reads, one tag of each type: `DB1.DBX0.0` (BOOL), `DB1.DBW2` (INT), `DB1.DBD4` (REAL), `DB1.DBD12` (DINT), `DB1` STRING at the ProductCode offset, `DB1` LREAL EnergyTotal, `MW10`, `M0.5`, `I0.0`, `Q0.1`, `IW64`, `DB20` RawInputs array.
- [ ] Values match the Tags page; Speed, counts and motor currents move.
- [ ] Write `DB1.DBD4` (SpeedSP) and a DB30 recipe value; the Tags page shows the write. A write to `DB1.DBD8` (Speed, read-only) fails.
- [ ] Pulse `DB1.DBX0.6` (Stop): the line goes Stopped and the bit returns to 0; `DB1.DBX0.5` restarts it.
- [ ] Subscriptions survive the "Network flap" scenario and recover afterwards.
- [ ] "PUT/GET switched off" scenario: tags go bad for two minutes, then recover without reconnecting by hand.
- [ ] "CPU goes to STOP": values freeze, then resume.
- [ ] Rename the device: does the connector show the new name anywhere (most read no identity)?
- [ ] 1215C at host.docker.internal:10242: PDU 240; a large DB read is split by the connector without errors.

## Independent tools
- [ ] `nmap --script s7-info -p 102 <host>`: Module `6ES7 516-3AN02-0AB0`, Basic Hardware, Version 2.9.2, System Name, Module Type, Serial (`S V-…`), Copyright.
- [ ] PLC4X (`s7://<host>?remote-slot=1`): identity probe classifies the 1516 as S7-1500 and the 1215C as S7-1200; PDU 1024 requested → 960 / 240.
- [ ] S7.Net (`CpuType.S71500`, slot 1): connects with TSAP 0x03xx, `ReadStatusAsync` = Run.
- [ ] Snap7 C client (Sharp7 / `snap7.dll`, python-snap7 2.x): `GetOrderCode` shows V3.3.0 on the 1516 (the boot loader, as on a real 1500) and V4.6.0 on the 1215C; `GetCpuInfo` fields line up.
- [ ] Kepware "Siemens TCP/IP Ethernet" (demo), model S7-1500, slot 1: tags read; "PUT/GET switched off" shows the device error.
- [ ] FactoryTalk Optix S7 TCP station (RemoteDeviceId 2 = OP): slot 1 works; the default slot 2 is refused; MaximumJobSizeInBytes 0 (243-byte jobs) works against the 1215C at PDU 240; a Peripheral tag (PIW64).
- [ ] Ignition Siemens driver, slot 0 (its default).
- [ ] Wireshark (s7comm dissector) shows no malformed frames for connect, setup, reads, writes, SZL (incl. the fragmented 0x001C on the 1215C) and the error replies.

## Against a real CPU (if one is available) — closes the open items in PROTOCOL.md §10
- [ ] What a wrong slot gets (DR, RST or silence) on a 1200 and a 1500.
- [ ] Item code for a read from an optimized DB.
- [ ] Reads / writes in STOP.
- [ ] AmQ and PDU a 1516 and a 1215C FW 4.x return to a 960 / 8 request.
- [ ] Raw SZL 0x001C from a 1200 FW 4.x, 0x0424 and 0x0131 bytes from both.
