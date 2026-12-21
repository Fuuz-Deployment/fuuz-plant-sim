# Acceptance: bourbon distillery (Modbus TCP)

Manual checks with real clients against the running simulator (in the fuuz-sim app, or from source with
`UI_PORT=7093 PROTOCOL_PORT=5593 npm start`). Use localhost:5593, unit id 1. The config UI is at
http://localhost:7093.

## Connect
- [ ] Modbus Poll / QModMaster / pymodbus: connect to localhost:5593, unit 1. The Clients page lists the connection.
- [ ] Unit id 7 is answered too (default `unitIdPolicy: any`). Set `strict` in Device → Protocol settings: unit 7 times out and unit 1 still answers.

## Read (0-based wire addresses. In 1-based tools, input 0 = 300001 and holding 0 = 400001)
- [ ] FC 4 at 0 x20: word 0 is the cooker state (0–8). Words 2–3 as a float, **low word first** (Modbus Poll "Float Little-endian byte swap" / Kepware "first word low"), give the mash temperature in °C. Words 4–5 as uint32 give the cook batch number (26047+).
- [ ] FC 4 at 1100 x30 (FV1): state, temperature 24–33 °C while fermenting, SG falling toward 0.998, ABV rising toward 8.3 %.
- [ ] FC 4 at 200 x16: word 1 is the doubler cut (3 heads / 4 hearts / 5 tails). Words 4–5 are the spirit safe ABV (hearts 74 → 63). FC 4 at 240 x6 reads the text "HEARTS".
- [ ] FC 4 at 400 x16: barrels today, barrels in bond (uint32, about 38 000), rickhouse temperature.
- [ ] FC 4 at 500 x18: bottling state 1, about 116 bpm, OEE 60–95 %.
- [ ] FC 2 at 0 x16: bit 0 plant running, bit 4 doubler on hearts, bits 10–15 fermenter cooling.
- [ ] Change Device → Protocol settings → word order to High word first: the same floats now read correctly with ABCD.

## Write
- [ ] FC 16 at holding 28: write float 150 (2 registers, low word first). Bottling speed rises to about 145 bpm.
- [ ] FC 16 at holding 24 with 200 → exception 03 (outside 100..140) and the value is unchanged.
- [ ] FC 5 coil 4 OFF: the bottling line stops (state 0, stop reason 2). Back ON resumes it.
- [ ] FC 5 coil 5 ON: every alarm is acknowledged and the coil reads back 0.

## Exceptions
- [ ] FC 8 or FC 43 → exception 01.
- [ ] FC 4 at 1270 x10 (past the end of the map) → 02. FC 3 at 50 → 02. FC 6 at holding 33 (a gap) → 02.
- [ ] FC 3 with quantity 126 → 03.

## Alarms, scenarios and faults
- [ ] Scenario "Condenser water hot": input 226 (spirit safe temperature) passes 30 °C, input 600 shows 303 and input 610 x20 shows the text. It clears after 15 min (sooner with a higher time factor).
- [ ] Scenario "Plant E-stop": input 602 = 3, input 500 = 3, input 536 = 901, for 2 min.
- [ ] Scenario "Barrel entry proof too high": input 416 goes above 125 and code 402 appears.
- [ ] Faults: Protocol error rate 1 gives exception 04 on every request. Power off: the port refuses connections. Comm loss: connections drop.

## Fuuz gateway (modbusTCP driver)
- [ ] Device: host host.docker.internal, port 5593, unit id 1 (the gateway runs in Docker and reaches the simulator on the host).
- [ ] The eight subscriptions from README "## Fuuz subscriptions" (`{ address, length, registerType, swapEndianness: false }`) each deliver an array of the stated length.
- [ ] Decode COOK[2..3] as float32 with arr[i] = low word. It matches the Tags page `COOK_MashTemp` to 2 decimals. COOK[4..5] as uint32 matches `COOK_Batch`.
- [ ] STATUS bit 4 toggles as the doubler moves through hearts (about every 4 h at time factor 1).

## Notes
- With time factor 1, a cook takes about 2.6 h, a doubler run about 4 h and a fermentation 72 h. Set Device → time factor 60 for a lively demo.
