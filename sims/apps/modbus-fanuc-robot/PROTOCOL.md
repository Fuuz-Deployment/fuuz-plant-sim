# modbus-fanuc-robot: what the simulator implements

A Modbus TCP server that behaves like a FANUC R-30iB Plus robot controller with the HMI device
(SNPX) and Modbus TCP options, running a pick-and-place program. Written in strict TypeScript, run by Node directly:
`src/server/index.ts` (framing, function codes, connection handling), `src/map.ts` (address
space), `src/fanuc.ts` (tables and word encodings), `src/robot.ts` (UOP handshake, program,
alarms), `src/schemas.ts` (Effect Schemas for env, settings, addresses and write requests). This file describes the behavior in the code; it is not a vendor reference. Modbus
addresses below are 0-based wire addresses (clients that count from 1 add 1).

## 1. Ports and connections

| Port | Use |
|---|---|
| TCP 502 (`PROTOCOL_PORT`; 5502 in the fuuz-sim app) | Modbus TCP |
| HTTP 8080 (`UI_PORT`; 7061 in the fuuz-sim app) | sim-core config UI and API |

- MBAP: protocol id must be 0 and length 2..254, otherwise the connection is closed. Requests on
  one connection are answered in order, each with its own transaction id; the unit id is echoed.
- Unit id: setting `unitIdPolicy` `any` (default) answers every id; `strict` answers only
  `unitId` (default 1) and sends no reply to others.
- Connection limit: setting `numModbus` (default 2, range 1..8). A new connection past the limit
  closes the **oldest** one.
- Idle timeout: setting `idleTimeoutS` (default 0, none).

## 2. Function codes

| FC | Function | Quantity |
|---|---|---|
| 01 / 02 | read coils / discrete inputs | 1..2000 |
| 03 / 04 | read holding / input registers | 1..125 |
| 05 | write single coil (value FF00 or 0000) | |
| 06 | write single register | |
| 15 | write multiple coils | 1..1968 |
| 16 | write multiple registers | 1..123 |

Any other function code (08, 22, 23, 43 ...) answers exception 01. There is no device
identification object, so the device name cannot be read over Modbus.

## 3. Fixed tables

| Table | Wire range | Signals |
|---|---|---|
| Discrete inputs | 0-9999 / 10000+ / 20000+ / 21000+ | DI / RI / UI / UO |
| | 22000+ / 23000+ / 24000+ / 25000+ / 26000+ / 27000+ | SI / SO / WI / WO / WSI / WSO |
| Coils | 0-9999 / 10000+ / 20000-29999 | DO / RO / F (flags) |
| Input registers | 0-999 / 1000+ / 2000+ / 3000+ | GI / GO / AI / AO |
| Holding registers | 0-16383 | assigned by `$SNPX_ASG` (§4); above that, always 0 |

Tags sit on these tables with `address: { table, address, format? }`; array tags fill consecutive
addresses. What the preset maps inside each range (DI[1..64], UI[1..18], UO[1..19], F[1..256],
GI / GO / AI / AO) is listed in README.md.

## 4. Holding registers through `$SNPX_ASG`

Setting `snpxAsg` is a list of `{ address (1-based), size, varName, multiply }`. Each entry maps a
block of holding registers to a robot variable. Variables are tags with
`address: { table: 'variable', varName }`.

| varName | Content |
|---|---|
| `R[n]@1.1` | numeric registers from R[n], one int16 each |
| `R[n]` | numeric registers from R[n], two words each: int32 × `multiply`, or float32 when `multiply` is 0 |
| `POS[0]` | current position, one 50-word position record |
| `PR[n]` | position registers from PR[n], 50 words each |
| `PRG[1]` | program status, 18 words |
| `ALM[n]` / `ALM[E n]` | active alarm list / alarm history from entry n, 100 words each |
| any other name | a scalar variable (for example `$MCR.$GENOVERRIDE`): int16 for size 1, int32 for size 2, float32 when `multiply` is 0, string for string tags |

Precedence for a holding register: a tag mapped directly on it, then `$SNPX_ASG`, then 0.
`R[]`, `PR[]` and scalar variables are writable when their tag is; `POS[0]`, `PRG[]` and `ALM[]` are
read-only and writes to them are ignored.

## 5. Word encodings and records

- 32-bit values (int32, uint32, float32) are **low word first** by default; setting `wordOrder:
  highFirst` reverses it. Integer registers multiply by `scale` / `multiply` before rounding.
- Strings: two characters per word, first character in the high byte, zero padded.
- Position record (50 words): X Y Z W P R as float32 (words 0-11), configuration flags
  (words 18-25), J1..J6 as float32 (words 26-37), joint-valid flag (word 44), user frame and
  tool frame numbers (words 45-46). Unused words read 0; an empty PR reads all 0.
- Program record (18 words): name (8 words), line, status (0 aborted, 1 paused, 2 running), parent
  name (8 words).
- Alarm record (100 words): facility code, alarm number, cause facility, cause number, severity
  code, year / month / day / hour / minute / second, message (40 words), cause text (40 words),
  severity name (9 words).

## 6. UOP handshake

UOP inputs UI[1..18] come from setting `uopSource`: `flags` (default) maps F[1..18] (coils
20000-20017) to UI[1..18]; `dout` maps DO coils through `doutMap`; `none` leaves them to the
simulator UI. The UI and UO signals read back as discrete inputs 20000+ and 21000+.

- CMDENBL is on when REMOTE, AUTO mode, teach pendant disabled, ENBL, *IMSTP, *HOLD and *SFSPD are
  on, no fault is active and servo power is on (settings `remote`, `mode`, `tpEnabled`).
- PNSTROBE rising edge latches the PNS bits (plus `pnsBase`), echoes the number on SNO and GO[1]
  and pulses SNACK for `snackPulseMs`. PROD_START falling edge runs the selected program.
- START falling edge resumes a paused program, or starts one unless `startForContinueOnly`.
- CSTOPI aborts; FAULT RESET clears alarms whose cause is gone and restores servo power; HOME runs
  a home macro. Dropping *HOLD pauses; dropping *IMSTP or *SFSPD raises a stop alarm.
- Starting without CMDENBL raises INTP-105; resuming without it raises INTP-106.
- Setting `minPulseMs` ignores shorter pulses. `autoRun` starts PNS0001 at power-up.

## 7. Alarms

Catalog alarms carry a code (`SRVO-050`) and a severity. The facility part maps to a numeric
facility code, and the severity name to a severity code, both written into the alarm record.
Severity effects: WARN does nothing; PAUSE and STOP stop motion and set FAULT; ABORT also ends the
program; SERVO, SERVO2 and SYSTEM also turn servo power off. GO[2] holds the newest active alarm as
facility × 1000 + number.

## 8. Errors and edge behavior

| Situation | Answer |
|---|---|
| unsupported function code | exception 01 |
| quantity out of range, bad byte count, wrong PDU length, coil value not FF00 / 0000, a float value that decodes to NaN or infinity | exception 03 |
| write covering only one word of a 32-bit value (or part of a string) | merged with the current words; setting `partialWrite: exception` gives 02 |
| start + quantity past 65535 | exception 02 |
| unmapped address | reads 0 and writes are ignored (setting `unmapped: exception` gives 02) |
| write to a read-only tag or variable | accepted, no effect |
| injected protocol error, internal error | exception 04 |
| any exception | also raises and clears alarm PRIO-490 (WARN), at most once a second |
| power off | port closed |
| comm loss / flap | connections dropped; refuse: new connections closed at once |
| latency | every reply delayed |

Writes (FC 05, 06, 15, 16) are all or none: every register of the request is checked and every value
decoded and checked before anything is written, so a request answered with an exception changes nothing.
Rejected writes are logged rate-limited: the first per register and exception code at once (protocol log
and console), the rest as one summary line every 10 s.

## 9. Not implemented

SNPX over its own protocol (only the Modbus face), FC 08 / 22 / 23 / 43, Modbus RTU, the meaning of
the other alarm-list letters beyond active and history, multiple program tasks (only PRG[1]),
extended axes (E1..E3 read 0), physical I/O ownership rules (every mapped DO accepts writes when
its tag is writable). The unit-id policy, the connection limit and the exception codes for
unmapped addresses are settings because real controller behavior there is unconfirmed.
