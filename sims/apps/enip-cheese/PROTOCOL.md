# enip-cheese: design notes, sources and numbers

Status: v0.1, 2026-11-29. Every number is marked **confirmed** (with its source) or **assumed**
(a plausible engineering choice, not from a source). The wire protocol is enip-logix's; its
byte-level research is in [../enip-logix/PROTOCOL.md](../enip-logix/PROTOCOL.md) and is not
repeated here.

## 1. Controller and protocol

| Item | Value | Status |
|---|---|---|
| Controller | ControlLogix 5580 `1756-L85E/B`, one controller for the make room | catalog confirmed ([Rockwell 5580 family](https://www.rockwellautomation.com/en-us/products/details.1756-L83E.html)); one controller for the whole plant is a simplification (real plants usually have one per area plus a PlantPAx / batch server) **assumed** |
| Product code | 168 (L81E…L85E = 164…168) | confirmed: enip-logix PROTOCOL.md §product codes (Logix Designer v38 EDS) |
| Firmware | 35.11 | assumed (any v33+ works the same for clients: instance-id addressing) |
| Controller name | `CHEESE_PLANT` (the device name; CIP class 0x64 / Program name) | assumed |
| Route | backplane port 1, slot 0, 13-slot chassis | assumed |
| EtherNet/IP | TCP + UDP 44818 at 198.18.0.92 on the host (`BIND_HOST`) | the Fuuz driver dials `<ip>:44818` |
| Tag model | controller-scoped UDT tags per unit (`Vat1`…`Vat6` of `CHEESE_VAT`, …), programs `Reception`, `Vats`, `Packaging`, `MainProgram` for program-scoped tags, `HMI` command UDT, alarm words | Logix conventions (enip-logix); scalar UDT tags rather than `Vat[6]` because the Fuuz ethernetIpPlc face cannot use `[` |

The Fuuz `ethernetIpPlc` driver is built on st-ethernet-ip 2.7.5: a subscription is
`{ tag, type, scope? }`. A UDT member path (`Vat1.pH`) reads with a symbolic segment per name.
A Logix STRING comes back from a plain `Tag` read as the 88-byte structure (LEN DINT + 82 SINT);
pycomm3 decodes it to text. Both are tested.

## 2. Process

### 2.1 Milk reception
| Item | Value | Status |
|---|---|---|
| Raw milk temperature | ≤ 7 °C (45 °F); limit alarm at 7.0 °C on each bay and silo | confirmed: PMO cooling requirement 45 °F / 7 °C ([NMPF](https://www.nmpf.org/tag/pmo/), [pumpsandsystems "From the grass to the glass"](https://www.pumpsandsystems.com/grass-glass)) |
| Antibiotic test | beta-lactam screen on every load before unloading; positive = load rejected | requirement confirmed (PMO Appendix N, no detectable residues); 8 min test time **assumed** (typical rapid-test kit) |
| Positive rate | 0.3 % of loads (+ scenario) | assumed |
| Reject on temperature | load > 10 °C rejected | assumed (plant policy; PMO only sets 7 °C) |
| Tanker | 21 000-24 500 L (≈ 5 500-6 500 US gal) every ~50 min (exponential) | assumed (common US tanker sizes) |
| Unloading | ~800 L/min, then a 6 min rinse | assumed |
| Silos | 4 × 120 000 L, insulated, agitated above 5 % | assumed |

### 2.2 HTST
| Item | Value | Status |
|---|---|---|
| Legal minimum | 72 °C (161 °F) for 15 s | confirmed: PMO; [Oregon HTST study guide](https://oregon.gov/oda/Documents/Publications/FoodSafety/HTSTStudyGuideENG.pdf) |
| FDV | diverts below the cut-in 72.0 °C back to the balance tank; forward again at ≥ 72.2 °C | cut-in at 72 °C confirmed (Oregon guide); 0.2 °C re-forward hysteresis and a 30 s minimum in divert **assumed** |
| Operating hold temperature | 73.0 °C set point (writable) | assumed (≈ 1 °C margin is typical) |
| Flow | 45 000 L/h timing pump; hold tube 202.5 L ⇒ 16.2 s at full flow | assumed |
| Regeneration | ~90 % (raw out = raw in + 0.9 × (hold − raw in)) | assumed (common HTST values 85-95 %) |
| Regen differential | pasteurized side ≥ 14 kPa (2 psi) above raw; booster fault → divert | PMO pressure-differential rule (pasteurized side higher) confirmed in principle; the 2 psi figure **assumed** |
| Cool-out | to the vat set temperature (31 / 33 °C) | assumed (cheese milk is delivered at setting temperature) |
| CIP | after 16 h running, 45 min | assumed |

### 2.3 Cheese vats (cheddar and mozzarella)
Six enclosed vats of 18 000 L; the HTST fills one at a time (~24 min), so vats queue for milk.

| Phase | Cheddar (`CHEDDAR-MILD`) | Mozzarella (`MOZZ-LMPS`) | Status |
|---|---|---|---|
| Fill | 18 000 L at 31 °C | 18 000 L at 33 °C | set temperature ~31 °C confirmed (cheddar make sheets, [MSU E-1617](https://archive.lib.msu.edu/DMC/extension_publications/e1617/e1617-1981.pdf)); vat size assumed |
| Ripen | 45 min, starter 1 %, pH 6.65 → 6.58 | 30 min, pH → 6.55 | ranges common in make sheets; exact values **assumed** |
| Set (rennet) | 30 min, ~0.2 L single-strength rennet / 1000 L, agitator off after 2 min | 25 min | rennet dose confirmed order of magnitude (85-115 g per 1000 lb in [Guelph cheesemaking ebook](https://books.lib.uoguelph.ca/cheesemakingtechnologyebook/chapter/8-3-firm-to-hard-cheese-low-temperature-provolone-cheddar/)); times assumed |
| Cut + heal | 15 min | 10 min | assumed |
| Cook | 35 min ramp to 38.5 °C | 25 min to 41 °C | cheddar cook to ~38-39 °C (100-102 °F) confirmed ([Wikipedia: manufacture of cheddar](https://en.wikipedia.org/wiki/Manufacture_of_cheddar_cheese), [Tetra Pak Dairy Processing Handbook ch. 14](https://dairyprocessinghandbook.tetrapak.com/chapter/cheese)); mozzarella 41 °C assumed |
| Stir | ≥ 35 min and until pH ≤ 6.21 | ≥ 30 min, pH ≤ 6.06 | whey pH at draining 6.1-6.4 / curd 6.0-6.1 confirmed (MSU E-1617; Guelph); the "wait for pH" rule is how slow acid shows up |
| Drain / pump-out | 15 min to the cheddaring belt | to the mozzarella line | assumed |
| CIP / rinse | 15 min at 50 °C | 15 min | assumed (real plants rinse between fills and CIP daily) |

Acid development is a constant rate per stage scaled by `Program:Vats.CultureActivity`
(= SIM_CultureActivity). At 40 % (phage / weak starter) stirring runs long; 20 min past the
recipe the plant raises `VAT_SLOW_ACID` (assumed threshold). Coagulum firmness is a logistic
curve over the set phase (100 % = cut point, assumed shape).

Yield: cheddar 10.2 ± 0.12 kg per 100 kg milk, mozzarella 10.8; −0.25 when the culture is slow.
**Confirmed order**: cheddar ≈ 10 kg per 100 kg milk (typical for 3.5-3.8 % fat milk, Van Slyke
yield equations give 9.5-10.5); the exact recipe values are assumed. Milk density 1.032 kg/L
(confirmed textbook value). Whey ≈ milk × (1 − yield).

### 2.4 Cheddaring, milling, salting, block forming
| Item | Value | Status |
|---|---|---|
| pH on the belt | from the drain pH (~6.2) towards 5.15, τ = 5000 s ⇒ ~2 h to 5.40 | cheddaring to pH 5.1-5.5 before milling confirmed (Guelph; MSU E-1617; Wikipedia); the curve **assumed** |
| Milling pH | ≤ 5.40 | confirmed range (mill at 5.2-5.4) |
| Mill rate | 4 500 kg/h | assumed |
| Salt | 2.6 % of milled curd (writable `Cheddar.SaltPct`); ~55 % retained | 2.5-3 % dry salting common; retention **assumed** |
| Blocks | 18.3 kg formed, 18.14 kg (40 lb) minimum net | 40 lb (18 kg) block format confirmed ([GCCA / WFLO commodity storage manual, cheese](https://www.gcca.org/system/files/WFLO-Commodity-Storage-Manual-2018Cheese%5B1%5D.pdf)); 640 lb blocks are another US format, not modelled |
| Tower vacuum | −80 kPa; fault −35 kPa | assumed |

### 2.5 Mozzarella line and brine
| Item | Value | Status |
|---|---|---|
| Stretch pH | 5.25 | pasta filata stretches at ~5.2-5.3, confirmed range; value assumed |
| Cooker-stretcher | water 75 °C, curd out ~60 °C, 2 500 kg/h | molding around 57-60 °C (135 °F) confirmed (patent literature, see search notes); rate assumed |
| Loaf | 2.72 kg (6 lb) | assumed |
| Brine | 21 % salt (SP), dosing below SP − 0.4; 10 °C (SP); 8 h residence | brines 18-24 % salt confirmed ([Dairy Foods: maintain high quality cheese brines](https://www.dairyfoods.com/articles/95161-maintain-high-quality-cheese-brines)); brine around 7-13 °C (45 °F cited); 10 °C and 8 h **assumed** |
| Brine pH | ~5.1-5.2 | assumed (brines are acidified to cheese pH) |
| Alarms | salt < 18 %, temperature > 13 °C | assumed limits |

### 2.6 Ripening rooms
| Item | Value | Status |
|---|---|---|
| Temperature | rooms 1-2 at 8 °C, room 3 at 10 °C; alarm > 13 °C | cheddar ripens at 4-12 °C (4-8 °C commercial, 12 °C for accelerated ripening: [UCC](https://research.ucc.ie/en/publications/accelerated-ripening-of-cheddar-cheese-at-elevated-temperatures/)) confirmed; SPs assumed |
| RH | ~86 % (alarm < 78 %) | 75-90 % reported; assumed |
| CO2 | 700-2 500 ppm | assumed |
| Capacity / inventory | 26 000 blocks per room; start 14 200 / 22 800 / 18 500 at 9 / 64 / 182 days | assumed |
| Shipping | from the oldest room, 250 blocks/h × stock / capacity: ~140 blocks/h at the ~44 000 blocks where it equals production | assumed |

Refrigeration failure: room 2 drifts to 18 °C with τ 5 200 s, so it passes 13 °C after ~1 h.

### 2.7 Packaging
| Item | Value | Status |
|---|---|---|
| Line | vacuum packer → checkweigher → metal detector → case (one 40 lb block per case) | standard US block line, confirmed in principle |
| Rate | 3.6 blocks/min (writable), design 4.0 | assumed |
| Checkweigher | net 18.25 ± 0.045 kg; reject < 18.14 kg or > 18.6 kg; 3 consecutive rejects stop the line for 3 min | 40.0 lb minimum confirmed (net-content law); distribution and 3-in-a-row rule assumed |
| Metal detector | 0.04 % rejects (8 % during `metal-contamination`) | assumed |
| OEE | per shift (06-14-22 UTC): A = run / planned (starved and faulted count as down), P = count / (run × design rate), Q = good / total | standard OEE definition; the plant runs 24/7 so planned = calendar |

### 2.8 Alarms and faults
Catalog alarms carry a `bit` (Plant.AlarmWord1 bits 0-31, AlarmWord2 bits 32-63) and a
`numCode`; Plant.AlarmCode shows the most severe active alarm (catalog: numCode; limit alarm:
10000 + the number in its code). Random equipment faults (settings.cheese.faultMtbfH, hours):
vat agitators 300 each, mill jam 120, seal bar 60, block-former vacuum 200, receiving pump 250,
stretcher 200; repaired after 8-25 min. All MTBFs **assumed**. Categories `safety`,
`foodSafety`, `majorFault`, `minorFault` are not cleared by HMI.FaultReset; `majorFault` stops
the controller (enip-logix behavior: status mode 5, logic freezes).

## 3. Search notes
Searched 2026-11-29: cheddar make procedure (temperatures, pH at draining and milling), PMO
reception temperature / antibiotic / HTST 72 °C-15 s and FDV, mozzarella brine strength and
temperature, cheddar ripening temperature and humidity, block formats, 1756-L83E/L85E. Sources
disagreed on ripening (4-8 °C vs 10-20 °C) and brine temperature (≈ 0-2 °C for flume cooling vs
7 °C for salting): the preset uses the middle and makes them set points.
