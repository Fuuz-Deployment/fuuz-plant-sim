# modbus-energy: register maps and device behaviour, with sources

**C** = confirmed in the cited vendor source · **U** = unconfirmed (our inference; flagged so a capture from a
real device can correct it). Researched 2026-11-29.

## Sources
- **[PM-XLSX]** Schneider Electric, `PM556x_PublicModbusRegisterList_10th_August-23.xlsx` (revision sheet up to
  PM5560 firmware 4.1.8), linked from https://www.se.com/us/en/faqs/FA234017/
- **[PM-UM]** PM5500 / PM5600 / PM5700 user manual HRB1684301-18 (12/2025),
  https://www.productinfo.schneider-electric.com/pm5500/595e2aa946e0fb0001f715da/PM5500%20user%20manual/English/HRB1684301-18.pdf
- **[LINK]** Link150 user guide DOCA0110EN-08, https://download.schneider-electric.com/files?p_Doc_Ref=DOCA0110EN&p_enDocType=User+guide&p_File_Name=DOCA0110EN-08.pdf
- **[FENA]** ABB FENA-01/-11/-21 Ethernet adapter module user's manual, Rev E,
  https://library.e.abb.com/public/d6a31af1808043ba8ef53980031041ea/EN_FENA01_11_21_UM_E_A4.pdf
- **[ACS]** ACS880 primary control program firmware manual 3AUA0000085967 Rev Y (2024-03-07) (third-party mirror;
  ABB's library refused the download)
- Community: Schneider FAQ FA332210 (0- vs 1-based lists), Home Assistant iEM3155 thread (manual 3000 → address
  2999), Schneider community thread on PM5560 FC04, Schneider KB FA252838 (gateway exception 0B).

## 1. PM5560

| Item | Here | Status |
|---|---|---|
| Register numbers (3000 current A … see README table) | as listed | C [PM-XLSX] |
| Wire address = register − 1 | yes | U, strong (Schneider "PDU + 1" convention, FA332210, HA thread) |
| Read with FC03 | all data on holding registers | C, weak (community thread) |
| FC04 | answers zeros (`inputRegisters: 'zero'`) | U (one report that FC04 at 3000 returned 0) |
| Float32 word order | high word first (ABCD) | U (universal in client configs; not stated by Schneider) |
| N/A values | INT16 0x8000, INT16U 0xFFFF, INT32 0x80000000, INT32U 0xFFFFFFFF, INT64 0x8000…, FLOAT32 0xFFC00000 | C [PM-XLSX Data Types] |
| Power factor | "4Q FP PF" float −2..2; the sim's loads are lagging, so the register holds 0..1 (quadrant 1) | encoding C [PM-XLSX]; values ours |
| Energy | float32 kWh at 2700… (delivered, received), INT64 Wh at 3204… (delivered, received), reactive / apparent | C [PM-XLSX] |
| Demand | active power present 3766, peak 3770 (float32 kW), both read-only (access R; a real meter resets the peak with command 2015 / 2016, not modelled, so a write gets 02) | C [PM-XLSX]; the 15-min block is approximated by a 300 s lag |
| THD | current A 21300, voltage A-N 21330 (float32 %) | C [PM-XLSX] |
| Identity | name 30, model 50, manufacturer 70 (20 registers UTF8 each), product ID 90 = **15235**, serial 130 (uint32), firmware 1637-1640 | C [PM-XLSX]; UTF8 packing 2 chars a register, high byte first: U |
| System | phases 2014, wires 2015, power system type 2016 (11) | C [PM-XLSX] |
| Gaps inside a block (e.g. 3034) | N/A filler 0x8000 | U |
| Addresses outside any block | exception 02 | U |
| Max registers per read | 125 | U (Modbus limit; consistent with the workbook's 125-register portals) |
| FC43/14 | VendorName "Schneider Electric", ProductCode "PM5560", revision | U (FC43 passes the meter's TCP filter [PM-UM]; other Schneider meters document it) |

The PM5560 also has its own Ethernet port (Modbus TCP 502, 32 connections) [PM-UM]. This preset puts the meters
on RS-485 behind a Link150, which is the other common installation and the one that exercises unit ids.

## 2. Link150 gateway

| Item | Here | Status |
|---|---|---|
| Unit id = serial slave address; devices need not be pre-defined | units 1-4 | C [LINK] |
| Response timeout, factory 3 s (0.1-10 s) | `serialTimeoutMs` 3000 | C [LINK] |
| Serial defaults 19200 baud, even, 2-wire | `serialBaud` 19200 | C [LINK] |
| Up to 32 Modbus TCP connections | `maxConnections` 32, refuse when full | C (count) [LINK]; refusal behaviour U |
| No response from a serial device → exception 0B after the timeout | yes | C, weak (KB FA252838) |
| 0A vs 0B for an unconfigured unit id | 0B after the timeout by default (`missingUnit`) | U |
| Unit 0 | no reply | U |
| Bus time | (request + reply + 11 bytes) × 11 bits / baud + 5 ms turnaround, one request at a time | model of RS-485 timing |

## 3. ACS880 + FENA-21

| Item | Here | Status |
|---|---|---|
| Profile ABB Drives Enhanced (51.02 = 1): CW 400001, REF1 400002, REF2 400003, SW 400051, ACT1 400052, ACT2 400053, DATA IN 400054… | yes | C [FENA] |
| Wire address = 6-digit register − 400001 | yes | U (standard convention) |
| Control word bits (OFF1, OFF2, OFF3, INHIBIT_OPERATION, RAMP_*, RESET bit 7, REMOTE_CMD bit 10) and the 0x047E → 0x047F start | yes; the sim runs when bits 0-3 and 10 are set and no fault is active; RAMP_OUT_ZERO (bit 4) = 0 ramps to zero, RAMP_HOLD (bit 5) = 0 holds, RAMP_IN_ZERO (bit 6) = 0 zeroes the ramp input | C [FENA pp.91-95] |
| Status word bits (0 RDY_ON … 12 EXT_RUN_ENABLE, 15 FBA_ERROR) | bits 0-5, 7-10, 12 modelled; running at setpoint reads 0x1337 | bit meanings C [FENA]; derived values U |
| Fault reset on a rising edge of bit 7 | yes | C [FENA] |
| REF1 / ACT1 20000 = 46.01 speed scaling (1800 rpm here); torque 10000 = 46.03 (100 %); power 10000 = 46.04 (30 kW here); current 10000 = 46.05 (45 A here) | yes | scaling rules C [FENA, ACS]; the 46.xx values are this preset's |
| Parameters 16-bit at 400000 + 100 × group + index (Address mode 0) | 01.01, 01.06, 01.07, 01.10, 01.11 (10 = 1 V), 01.13, 01.14, 01.18-01.20 (kWh 10 = 1, rolls over at 1000), 01.31, 04.01, 05.01, 05.02, 05.10, 05.11 (% of fault limit), 46.01 | C [FENA formula, ACS scalings] |
| 32-bit parameter area (420000 + 200 × group + 2 × index) | not implemented | — |
| DATA IN 1-3 mapped (52.01-52.03) to 01.14, 01.07, 01.11 | yes | C as an example [FENA]; mapping is this preset's |
| Function codes 03, 06, 16, 23, 43/14 | yes; anything else → 01 | list C [FENA]; the 01 reply U |
| Unmapped register → 02 | yes | U |
| Write to a read-only register → 04 | yes (`readOnlyWrite: exception04`) | C [FENA pp.114-115: internal error 0x70 "Read-only" is reported with exception 04]; a zero write is also refused here |
| Two Modbus/TCP connections | yes, a third is refused | count C [FENA]; refusal U |
| FC43 strings "ABB", "FENA-21", "3.10", "www.abb.com" | yes; read device id code 03 (extended) is answered at the regular level | object ids C [FENA]; strings U; code 03 per Modbus Application Protocol V1.1b3 §6.21 |
| Ramp | linear, 4 s 0 → 1800 rpm (23.12 / 23.13 set to 4 s in this preset) | our model |
| Unit id ignored | `unitIdPolicy: any` | U |
| Fault codes (2310 overcurrent, 4210 IGBT overtemperature, 3220 DC undervoltage), warning A4290 | catalog | codes from [ACS] fault list |
| Diagnostic registers 400090-400095 (failed FC, internal error code …) | not implemented | C exist [FENA] |
