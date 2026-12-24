# FANUC R-30iB Plus robot (Modbus TCP) simulator

Acts like a FANUC R-30iB Plus controller with the **HMI Device (SNPX)** and **MODBUS TCP (R800)**
options, running a pick-and-place program. A Modbus client sees FANUC's fixed tables, a
`$SNPX_ASG` holding-register map, the UOP handshake and FANUC alarm records. What it implements:
[PROTOCOL.md](PROTOCOL.md). Client checklist: [ACCEPTANCE.md](ACCEPTANCE.md).

| | Port (fuuz-sim app) | Env var (default from source) |
|---|---|---|
| Modbus TCP | 5502, unit 1 | `PROTOCOL_PORT` (502) |
| Config UI + API | 7061 | `UI_PORT` (8080) |

The fuuz-sim app starts it with the environment in [install/sim.json](install/sim.json). The Fuuz device gateway
(`sims-gateway`, in Docker) reaches it at `host.docker.internal:5502`.

Run from source (Node.js 22.18 or later, which runs the TypeScript directly):

```
npm ci
UI_PORT=7061 PROTOCOL_PORT=5502 npm start   # node src/main.ts; PRESET defaults to fanuc-r30ib-plus; port 502 needs admin on Linux
npm test                                    # 17 tests over Modbus with modbus-serial's client (+1 pymodbus test if installed)
```

Other env vars: `PRESET`, `DEVICE_NAME`, `TIME_FACTOR`, `SEED`, `STATE_FILE` (default `.data/config.json`),
`ADVERTISE_HOST` / `ADVERTISE_PORT` (what the Device page shows clients to use).

## Address map (0-based wire addresses; FANUC, Kepware and Ignition count from 1)

| Table | Wire | Content |
|---|---|---|
| Discrete inputs (FC 2) | 0-63 | DI[1..64]: DI[1] part present, DI[2] last part rejected, DI[3] place nest occupied |
| | 10000-10007 | RI[1..8]: RI[1] gripper closed, RI[2] gripper open |
| | 20000-20017 | UI[1..18] read-back: *IMSTP, *HOLD, *SFSPD, CSTOPI, FAULT RESET, START, HOME, ENBL, PNS1-8, PNSTROBE, PROD_START |
| | 21000-21018 | UO[1..19]: CMDENBL, SYSRDY, PROGRUN, PAUSED, HELD, FAULT, ATPERCH, TPENBL, BATALM, BUSY, SNO1-8, SNACK |
| | 22000-22015 / 23000-23015 | SI / SO (SO[0] REMOTE) |
| Coils (FC 1/5/15) | 0-63 | DO[1..64] (DO[1] toggles each cycle) |
| | 10000-10007 | RO[1..8]: RO[1] gripper close, RO[2] open |
| | 20000-20255 | F[1..256]; **F[1..18] drive UI[1..18]** (UI on Rack 34) |
| Input registers (FC 4) | 0-7 / 1000-1007 | GI[1..8] / GO[1..8]: GO[1] selected PNS, GO[2] active alarm (facility×1000+number), GO[3] cycle count |
| | 2000-2003 / 3000-3003 | AI[1..4] (AI[1] vacuum counts) / AO[1..4] |
| Holding registers (FC 3/6/16), `$SNPX_ASG` | 0-99 | `R[1]@1.1`: R[1..100] as int16 (R[1] cycles, R[2] cycle ms, R[3] good, R[4] rejected). After 32 767 cycles the program restarts R[1], R[3] and R[4]; a cycle over 32.7 s reads 32 767 ms here and in full as float at 102 |
| | 100-199 | `R[1]` `$MULTIPLY 0`: R[1..50] as float32 |
| | 1000-1049 | `POS[0]`: current position, FANUC 50-word record |
| | 1050-1099 | `PR[1]`: home position |
| | 2000-2017 | `PRG[1]`: program name, line, status (0 aborted, 1 paused, 2 running), parent |
| | 3000-3099 | `ALM[1]`: newest active alarm, 100-word record |
| | 3100-3399 | `ALM[E1]`: alarm history, newest 3 |
| | 4000-4001 | `$MCR.$GENOVERRIDE` int32 |
| | 16384+ | always 0 |

32-bit values are **low word first** (FANUC, confirmed); strings put the first character in the
high byte. The `$SNPX_ASG` table itself is editable under Device → Protocol settings → Edit as JSON.

## Driving the robot like a PLC
At power-up the flags hold *IMSTP, *HOLD, *SFSPD and ENBL on and the robot runs `PNS0001`
(setting *Start PNS0001 at power-up*). To do the handshake yourself: pulse CSTOPI (F[4], coil
20003), pulse FAULT RESET (F[5]), set PNS bits (F[9..16]), raise PNSTROBE (F[17]) and wait for
SNACK (UO[19]) with the number echoed on SNO (UO[11..18]), then pulse PROD_START (F[18]): PROGRUN
comes on and R[1] counts cycles. Drop *HOLD (F[2]) to hold, raise it and pulse START (F[6]) to
resume. Starting without CMDENBL raises INTP-105.

## Settings (Device → Protocol settings)
Word order, unit-id policy (any / strict), `$NUM_MODBUS` (default 2; a new connection closes the
oldest), idle timeout, unmapped addresses (read 0 or exception 02), UOP source (`flags`, `dout`
with a UI→DO map, or `none`), minimum UOP pulse, REMOTE / AUTO / TP enabled / START for CONTINUE
only, cycle time, reject rate, and the `$SNPX_ASG` table.

Registers and counters are not saved: they start again when the simulator restarts. Only the configuration is kept.

## Choices where FANUC behavior is unconfirmed (PROTOCOL.md §8, §9)
- Unsupported function codes (23, 22, 8, 43 …) answer exception 01. Bad quantities 03, beyond
  65535 02, injected device failure 04. Unmapped addresses read 0 by default. Every exception also
  posts **PRIO-490 Modbus TCP Server Error** (WARN), at most once a second.
- Unit id: any id is answered by default; *strict* drops other ids without a reply.
- Writes to read-only variables (POS[0], PRG[], ALM[]) and to non-writable tags are accepted and
  ignored, as FANUC's SNPX does for owned I/O.
- **Rename** changes the name in the UI and API only: FANUC's Modbus server has no identity object
  (no FC 43), so a client cannot read the device name. The controller identity fields are display only.
- ALM[1] is the active list and ALM[E1] the history; FANUC's meaning of the letter variants is unconfirmed.
