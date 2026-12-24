# modbus-energy: what the sim implements on Modbus TCP

This describes the sim as its code defines it: `src/server/index.ts` (protocol), `src/map.ts` (address space,
encodings) and `tools/make-presets.mjs` (the two presets). Hand checks are in [ACCEPTANCE.md](ACCEPTANCE.md).

## 1. Transport and ports

- Modbus TCP server on `PROTOCOL_PORT` (default 502); config UI and API on `UI_PORT` (default 8080). In the fuuz-sim
  app, the meters (`msb1`) are on 5565 (UI 7065) and the drive (`drive`) on 5566 (UI 7066); the Fuuz gateway, in
  Docker, reaches them at `host.docker.internal`.
- MBAP framing: the reply copies the transaction id and unit id; protocol id is 0. A frame with a protocol id other
  than 0, or an MBAP length under 2 or over 254, closes the connection without a reply.
- Requests on one connection are answered in order, so pipelined requests are fine.
- Connection limit: `maxConnections` (default 8). When full, `connectionLimit: refuse` resets the new connection
  and `closeOldest` closes the oldest one. `idleTimeoutS` > 0 closes an idle connection.

## 2. Function codes and exceptions

| FC | Function | Limits |
|---|---|---|
| 01 / 02 | Read coils / discrete inputs | 1-2000 bits |
| 03 / 04 | Read holding / input registers | 1-125 registers (or `units[].maxReadWords`) |
| 05 / 06 | Write single coil / register | coil value FF00 or 0000 |
| 15 / 16 | Write multiple coils / registers | 1-1968 bits / 1-123 registers, byte count must match |
| 23 | Read/write multiple registers | read 1-125, write 1-121; the write happens first |
| 43 / 14 | Read device identification | when `fc43` is on; objects from `units[].identity` |

`units[].functions` narrows the list for a unit. Exceptions:
- `01`: function not offered by the unit, or FC43 with `fc43` off or a MEI type other than 14.
- `02`: start + quantity past 65535; an unmapped address when `units[].unmapped` is `exception`; a write to an
  unmapped register; a write to a read-only tag (unless `readOnlyWrite: exception04`); a write that covers only
  part of a multi-register value when `units[].partialWrite` is `exception`.
- `03`: quantity out of range, byte count or PDU length wrong, a value the tag rejects (a float that decodes to
  NaN or infinity), FC43 read code other than 1-4.
- `04`: `readOnlyWrite: exception04` on a read-only write, the injected `protocolError` fault, or an internal error.
- `0A` / `0B`: gateway mode only (section 5).

Writes (FC05, 06, 15, 16, 23) are all or none: every register of the request is checked and every value decoded
and checked before anything is written, so a request answered with an exception changes nothing (with FC23 the
read is not done either). `units[].partialWrite` decides a write that covers only some registers of a
multi-register value (one word of a float32, say): `merge` (default) combines the new words with the current
ones, `exception` refuses the request with 02. Rejected writes are logged rate-limited: the first per unit,
register and exception code at once in the protocol log and on the console, the rest as one summary line every
10 s.

FC43 read codes: 1 basic (objects 0-2), 2 regular (0-6), 4 one object (02 if absent). Code 3 (extended) has no
private objects here, so it is answered at the regular level (Modbus Application Protocol V1.1b3 §6.21). A stream
starting past the device's last object restarts at object 0.

## 3. Encodings

- Addresses in the presets are 0-based wire addresses. The presets' own register numbers are wire + 1 (meter) and
  wire + 400001 (drive).
- Formats: int16, uint16, int32, uint32, int64, uint64, float32, float64, string (2 characters a register, first in
  the high byte). Multi-word values follow `units[].wordOrder` (both presets: high word first). `scale` sets
  raw = value × scale for integer formats.
- A bad-quality tag reads as the format's N/A value: float32 `0xFFC00000`, int16 `0x8000`, uint16 `0xFFFF`,
  int32 `0x80000000`, uint32 `0xFFFFFFFF`, int64 `0x8000000000000000`.
- Inside a unit's `blocks` (0-based ranges), an unmapped register reads the fill value (default `0x8000`), so a
  read across a gap in a block succeeds. Outside the blocks, `unmapped` decides: `zero`, `ffff` or `exception` (02).
- `inputRegisters`: `map` (own input-register tags), `zero` (FC04 answers zeros), `mirror` (the holding registers).

## 4. Preset address maps

**`schneider-link150-pm5560`** (gateway mode, units 1-4, FC03 holding registers, `inputRegisters: zero`,
`unmapped: exception`). The same map on every unit; wire addresses:

| Wire | Value | Wire | Value |
|---|---|---|---|
| 29 / 49 / 69 | meter name / model / manufacturer (string, 20 words) | 2999-3005, 3009 | current A, B, C, N, avg (float32 A) |
| 89 | product ID (uint16) | 3019-3031, 3035 | voltage A-B, B-C, C-A, L-L avg, A-N, B-N, C-N, L-N avg |
| 129 | serial (uint32) | 3053-3059 | active power A, B, C, total (kW) |
| 1636-1638 | firmware (uint16 ×3) | 3067 / 3075 | reactive (kVAR) / apparent (kVA) power total |
| 2013-2015 | phases, wires, power system type | 3083 | power factor total (lagging load: 0..1) |
| 2699 / 2701 | active energy delivered / received (float32 kWh) | 3109 | frequency (Hz) |
| 2707 / 2715 | reactive / apparent energy delivered | 3203 / 3207 / 3219 | Wh delivered, Wh received, VARh delivered (int64) |
| 3765 / 3769 | demand present / peak (kW) | 21299 / 21329 | THD current A / voltage A-N (%) |

Blocks: 29-139, 1636-1644, 2013-2016, 2699-2722, 2999-3110, 3199-3250, 3763-3804, 21299-21338. Every register
is read-only; a write gets 02. FC43 answers vendor, product code, revision, product name and model name per unit.

**`abb-acs880-fena21`** (device mode, unit 1, FC 03, 06, 16, 23, 43 only, `unmapped: exception`,
`readOnlyWrite: exception04`, `maxConnections` 2, refuse when full). Wire addresses:

| Wire | Value |
|---|---|
| 0 / 1 / 2 | control word, reference 1 (speed, ±20000 = ±1800 rpm), reference 2: writable |
| 50 / 51 / 52 | status word, actual 1 (speed, 20000 = 1800 rpm), actual 2 (torque, 10000 = 100 %) |
| 53 / 54 / 55 | data in 1-3: output power, motor current, DC voltage |
| 100 × group + index − 1 | parameters (16-bit; 04.01, 05.01, 05.02 and 46.01 unsigned): 01.01 speed, 01.06 frequency, 01.07 current, 01.10 torque, 01.11 DC voltage, 01.13 output voltage, 01.14 power, 01.18-01.20 GWh / MWh / kWh, 01.31 ambient, 04.01 fault code, 05.01 / 05.02 on / run days, 05.10 board temperature, 05.11 inverter temperature %, 46.01 speed scaling |

The control word runs the drive when bits 0-3 are set and no fault is active (`0x047F`); `0x047E` ramps
it to a stop (linear, 4 s for 0 → 1800 rpm). Bit 4 = 0 ramps the output to zero, bit 5 = 0 holds it, bit 6 = 0
zeroes the ramp input. With bit 10 (REMOTE_CMD) = 0 the drive takes only bits 0-2 and keeps the last control word
and reference. A fault code written to 04.01 trips the drive; a rising edge on bit 7 clears it. Status
word bits set by the model: 0 ready on, 1 ready run, 2 ready ref, 3 tripped, 4 / 5 follow control bits 1 / 2,
7 alarm (inverter temperature ≥ 94 %), 8 at setpoint, 9 remote (control bit 10), 10 above 1700 rpm in either direction, 12 always 1.

## 5. Unit ids and edge behavior

**Gateway mode** (`mode: gateway`):
- Unit 0 (broadcast) gets no reply.
- A unit id not in `units`: `missingUnit` decides. `exception0B` (default) waits `serialTimeoutMs` (preset: 3000 ms)
  then answers 0B; `exception0A` answers 0A at once; `silent` sends nothing.
- A configured unit with `present: false` answers 0B after `serialTimeoutMs`.
- Requests to the serial bus run one at a time across all connections. Each holds the bus for
  (request + reply + 11 bytes) × 11 bits / `serialBaud` plus `turnaroundMs` (preset: 19200 baud, 5 ms).

**Device mode** (`mode: device`): `unitIdPolicy: any` answers every unit id (0 and 255 included) as the first unit
and echoes the id sent; `strict` drops other ids without a reply. A unit with `present: false` sends no reply.

**Faults** from the shared core: power off closes the port; comm loss or flap drops connections; latency delays
replies; protocol error answers 04; bad quality gives the N/A values above.

## 6. Not implemented

- Energy totals are not kept over a restart of the simulator: they start again from the preset's meter readings.
- Modbus RTU / ASCII, and the serial side of the gateway (the bus is timed, not wired).
- Setup and command registers: identity and configuration registers are constants; demand peak and energy
  counters cannot be reset over Modbus.
- Diagnostic registers beyond the maps above; the drive's 32-bit parameter area; parameters not listed.
- FC 07, 08, 11, 12, 17, 20, 21, 22, 24 and FC43 MEI types other than 14.
- Coils and discrete inputs (neither preset maps any).
- Demand intervals: demand present follows the load with a 300 s lag rather than a block calculation.
