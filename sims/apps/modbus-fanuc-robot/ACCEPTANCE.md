# Acceptance: FANUC robot (Modbus TCP)

Run against the Fuuz gateway's Modbus TCP driver (and Kepware / Ignition where available) with the
simulator on this computer at `localhost:5502` (the gateway, in Docker, uses `host.docker.internal:5502`), unit 1. Mark each line pass / fail and
note the driver version. Nothing here writes to a Fuuz tenant beyond the device you create for it.

## Connect
- [ ] The driver connects to host.docker.internal:5502 (or localhost:5502 from this PC), unit 1; the client appears on the Clients page.
- [ ] With two other clients connected, a third connection closes the oldest (`$NUM_MODBUS` 2). Raise it in settings if the gateway opens several sockets.

## Read (note whether the driver addresses 0- or 1-based: UO[1] is wire 21000 = 1x21001)
- [ ] Discrete inputs: UO[1] CMDENBL (21000) on, UO[3] PROGRUN (21002) toggling with the program, UO[6] FAULT (21005).
- [ ] Coils: F[1] (20000) on, DO[1] (0) toggles each cycle.
- [ ] Input registers: GO[3] (1002) counts cycles; AI[1] (2000) moves around 6500.
- [ ] Holding registers: R[1] int16 (0) counts cycles; R[11] float32 at 120-121 reads 2.5 with **low word first** (Kepware "First Word Low" on; Ignition "Reverse Word Order" on).
- [ ] POS[0] X float32 at 1000-1001 moves between 500 and 650 mm during the cycle.
- [ ] PRG[1] status (2009) is 2 while running; name string at 2000-2007 reads PNS0001.

## Write
- [ ] Coil write F[2] (20001) OFF holds the robot: UO[4] PAUSED and UO[5] HELD on. ON, then a pulse on F[6] (20005) resumes.
- [ ] Coil pulse F[4] (20003) CSTOPI aborts; PNS handshake (F[9..16], F[17], wait UO[19], pulse F[18]) starts the selected program.
- [ ] Holding register write R[20] (19) = 1234 shows in the UI; R[20] float32 at 138-139 reads 1234.
- [ ] Override int32 at 4000-4001 written to 50 slows the cycle (R[2] cycle time roughly doubles).

## Alarms and faults
- [ ] Scenario "Collision detect": FAULT on, SYSRDY off, ALM[1] at 3000 reads facility 11, number 50, severity 54; GO[2] = 11050. A pulse on F[5] clears it.
- [ ] Unsupported function code (e.g. FC 23 if the driver can send it) → exception 01, PRIO-490 in the alarm history.
- [ ] Faults page: latency 1.5 s → the driver's timeout / retry behavior is visible; protocol errors → exception 04; comm loss and power off → the driver reports the device offline and reconnects afterwards.

## Notes
| Item | Result | Driver / version |
|---|---|---|
| | | |
