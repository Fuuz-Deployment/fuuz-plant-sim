# modbus-energy acceptance (run on the host, against the compose stack)

Start: `docker compose -f apps/modbus-energy/docker-compose.yml up -d --build` (from sims/), or the root compose.
Meters: `localhost:5565` (plant-floor `172.30.0.65:502`), units 1-4. Drive: `localhost:5566` (`172.30.0.66:502`).

## 1. Any Modbus client (pymodbus, Modbus Poll, QModMaster)
- [ ] Unit 2, FC3 @ 29 × 20 → "MCC-3 LINE 3"; @ 89 → 15235; @ 3059 × 2 float ABCD → Line 3 kW.
- [ ] Unit 1, @ 3203 × 4 int64 → Wh, increasing; equals float kWh @ 2699 × 1000.
- [ ] Unit 9 → exception 0B after 3 s; unit 0 → no reply.
- [ ] UI (7065) → Scenarios → "Compressor meter off the bus": unit 3 answers 0B for 2 minutes.
- [ ] Drive, @ 50 → 0x1337 while running at set point; write 0x047E @ 0 → speed @ 51 ramps to 0; 0x047F → back.
- [ ] Drive UI (7066) → Scenarios → "Overcurrent trip": SW bit 3 set, @ 400 (04.01) = 0x2310; reset with 0x04FE, 0x047E, 0x047F.

## 2. Fuuz gateway (Modbus TCP driver)
- [ ] One Modbus TCP device per meter (172.30.0.65:502, unit 1-4) and one for the drive (172.30.0.66:502); a
      `modbusValues` subscription on kW (3059 float), kWh (2699 float), status word (50) updates.
- [ ] Device faults (UI → Faults → Comm loss / Power off): the gateway reports the device down and recovers.

## Verified here (2026-11-29)
- `npm test`: 20 tests with modbus-serial and raw Modbus frames:
  - meters: identity, consistent electrical values, sub-metering, float and INT64 energy, block gaps and 02, FC4 zeros, FC43, 0B for silent and unplugged units, unit 0, bus timing, read-only and demand-reset writes, the N/A value on bad quality, comm loss
  - drive: running status word, stop / start ramp, reference writes, trip and bit-7 reset, FC4 → 01, unmapped → 02, any unit id, FC23, FC43, the 2-connection limit
  - preset generation and validation
- The image builds, and both containers run healthy on plant-floor. The four meters, the 0B reply and the drive status word were read from the host, and FC3 reads of both devices answered from inside `plant-sim-gateway-1`.
- Not verified: the Fuuz Modbus driver, pymodbus against these presets, a capture from a real PM5560 / ACS880.
