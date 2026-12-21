# mqtt-auto-plant: design and sources

What a real automotive assembly plant runs, what it publishes, and the numbers this simulator uses.
Every number is marked **confirmed** (with its source) or **assumed** (engineering judgement /
common industry practice, not checked against a primary source in this pass).

## 1. The plant and its control systems

A North American OEM assembly plant (BMW Spartanburg is the model for scale) has four main shops
plus end-of-line test, each with its own PLC/robot cells and line-level controls:

- **Press shop:** tandem lines (5–6 presses, robot or crossbar transfer) and servo transfer presses
  stamping outer panels from coil blanks. Line PLC (typically Logix or S7), die-protection sensors,
  tonnage monitors, quick die change (SMED) with die carts / moving bolsters.
- **Body-in-white:** robot weld cells (underbody, side framing / framer, respot), resistance spot
  welding with weld controllers (current, time, electrode force), servo tip dressers and automatic cap
  changers; a synchronous main line with a body store (buffer) before paint.
- **Paint:** pretreatment (phosphate / zirconium spray and dip), cathodic e-coat (ELPO) with rectifiers,
  e-coat oven, sealer, primer / basecoat / clearcoat booths with conditioned downdraft air, topcoat
  oven, inspection and spot repair, painted body store (PBS) feeding GA in sequence.
- **General assembly:** a moving line (skillets / overhead), dozens of stations at a fixed takt; andon
  cords / buttons at each station with team-leader acknowledgement and a fixed-position stop.
- **End of line:** wheel alignment, roll / dyno test, brake test, water test, then audit and shipping.

Plant data is increasingly brought together on MQTT: plain-JSON UNS topics organized by ISA-95 level
(enterprise / site / area / line / cell) and Sparkplug B from edge gateways. There is no single UNS
standard; this app uses the same envelope as `mqtt-factory` (assumed common practice).

## 2. Numbers used

| Item | Value in the sim | Status |
|---|---|---|
| Plant output | ~430 vehicles per 8 h shift at 60 s takt (BMW Spartanburg: >1,500 vehicles/day over two shifts and several lines) | confirmed for the real plant's scale ([BMW Group Plant Spartanburg](https://www.bmwgroup-werke.com/spartanburg)); our single line is assumed |
| GA takt | 60 s (writable 45–90 s); BMW logistics material cites a 90 s takt on one line | 55–65 s assumed (brief); 90 s example from search, unconfirmed which line |
| Shifts | 3 × 8 h, breaks 10 / 30 / 10 min | assumed (BMW reports two shifts; Ward's: two 10 h shifts in 2007) |
| Tandem press line SPM | 12–15 rated (90 % override → 11–14) | confirmed: automated tandem lines 12–15 SPM, servo tandem 18–20 ([SEYI](https://www.seyi.com/list/cate-262359.htm), [AIDA / Honda servo line](https://www.aida-global.com/pdf/news/Honda-Deep-Draw-Servo-Press-Line.pdf)) |
| Servo transfer press SPM | 14–18 rated | confirmed range (servo transfer up to 25–35, [Schuler](https://www.schulergroup.com/), [Fagor](https://www.directindustry.com/prod/fagor-arrasate-scoop/product-68673-1223805.html)); our dies are conservative |
| Press tonnage | 1400–2300 t per die, 2500 t capacity, alarm > 97 % | assumed |
| Die change (SMED) | ~8 min tandem, ~4.5 min transfer, lognormal spread | assumed (modern lines 3–10 min) |
| Die run length | 300–1400 hits | assumed |
| Press scrap | 0.8 %, 5 % on the first 10 hits after a die change | assumed |
| Spot welds per body | 4600 (1350 underbody + 1800 framing + 1450 respot) | confirmed range: ~4000 ([typeset paper](https://typeset.io/pdf/the-effect-of-spot-weld-failure-on-dynamic-vehicle-4nyo5dhgmy.pdf)), 4,500–6,500 ([SAE 2011-01-0794](https://saemobilus.sae.org/papers/cae-based-multi-objective-optimization-approach-spot-weld-connections-layout-automotive-structure-2011-01-0794)), 5000–7000 ([AWS Welding Journal](https://www.aws.org/magazines-and-media/welding-journal/2025/january/wj-jan-24-feature-03-huang-hypertherm/)) |
| Weld current / time | 9.5–10.2 kA setpoints, ~260 ms; < 8.0 kA = weld defect, alarm < 8.2 kA | assumed (typical RSW schedule for coated mild steel); not found in the search |
| Tip dressing / caps | dress every 250 welds per robot, cap change after 40 dresses (45 s) | assumed |
| BIW cycle | 56 s (ideal 52 s) | assumed, slightly faster than GA to keep the buffer full |
| Booth climate | 23 ± 0.7 °C, 62 ± 5 %RH, 0.4 m/s downdraft; quality window 22–24 °C / 55–70 %RH | brief + assumed; ASTM D1640 lab conditions are 23 ± 2 °C / 50 ± 5 %RH (search, garbled); waterborne booth setpoint 70–75 °F ([Global Finishing](https://globalfinishing.com/2018/09/05/what-is-the-correct-temperature-setting-for-my-paint-booth/)) |
| Ovens | e-coat 180 °C (alarm < 170), topcoat 140 °C (alarm < 135) | assumed (brief 140–180 °C); one DOE source cites 285 °F (140 °C) cure ([energy.gov](https://www.energy.gov/sites/prod/files/2016/05/f31/Advanced%20Coatings%20for%20Automotive%20Applications.pdf)) |
| Film build | e-coat ~20 µm, primer ~30, base ~15, clear ~45, total ~110 µm | assumed (common OEM stack) |
| Paint FTT | ~92 % base, worse when the booth is out of window or an oven below cure | assumed |
| EOL tests | toe 0.15 ± 0.035°, camber −0.6 ± 0.15°, roll 120 km/h (BEV 140), brake front 6.6 / rear 3.9 kN, imbalance < 20 %, water leak 1.2 % | assumed; EOL FTT ~94 % |
| Andon | mean one pull per 7 min, 60 % cleared in 10–40 s, 30 % in 40–120 s, 10 % 2–7 min; line stops if not cleared at the end of the takt | assumed (Toyota-style fixed-position stop) |
| VIN | ISO 3779 / 49 CFR 565 layout with the North American check digit; WMI `5AC` is fictional | layout confirmed (public standard); WMI assumed |

## 3. Model

`src/plant.ts` runs the plant on simulated time (the core's `timeFactor`), in sub-steps of ≤ 1 s.

- **Press lines:** RUNNING → (run quantity reached) CHANGEOVER (SMED) → new die, new run id; FAULT on
  an MTBF clock (catalog alarm `PL<n>_FAULT` with the reason); BREAK. Strokes, panels (1–4 per stroke)
  and scrap only count while running. OEE per line (ideal = rated SPM).
- **BIW:** three cells on a synchronous line; welds accrue through the cycle, tip dresses and electrode
  life follow the weld count, cap change at 0 % (CHANGEOVER), robot faults per cell (`BIW_*_FAULT` with
  robot number and fault text), BLOCKED when the body store is full. A new body (body id + VIN + order
  mix) starts at the underbody cell; a weld below `weldDefectKa` marks the body.
- **Paint:** 30 positions at 57 s; each body records the e-coat voltage, oven temperatures and booth
  climate it saw; at inspection its defect probability is `paintDefectBase` + penalties (booth out of
  window 0.08 / °C and 0.04 / %RH, oven below cure +0.3). BLOCKED when the PBS is full, STARVED when the
  body store is empty, conveyor FAULT on an MTBF clock.
- **GA:** 30 stations indexing every takt from the PBS (gaps when it is empty: STARVED, `GA_STARVED`);
  andon pulls stop the line at the end of the takt (ANDON STOP, `GA_ANDON_STOP`); conveyor faults.
- **EOL:** 4 stands at 52 s; a vehicle passes first time if all four tests pass, else goes to repair
  (20–90 min) and is shipped afterwards.
- **OEE:** exponentially weighted over 1 h (seeded with typical values so the numbers are sensible
  at start). Availability = running / planned (breaks are not planned time), performance = ideal
  cycle × count / running time, quality = good / total. Plant OEE = GA availability × GA performance ×
  paint FTT × EOL FTT.
- **Shift / plan:** plan = productive seconds / takt; plan-to-date likewise; counters reset at shift
  change; when the sim starts mid-shift the counters are seeded as if the shift had run normally.

## 4. MQTT

Reused from the workspace app `apps/mqtt-factory` (`@fuuz-sims/mqtt-factory`, deep import of
`src/server/index.ts`): the Sparkplug B 3.0 edge node (checklist in `apps/mqtt-factory/PROTOCOL.md` § 2),
the UNS publisher (its `_status` is a JSON envelope, so a JSON-only consumer never sees a bare string)
and the connection layer. Changes: on-change publishing for tags with `address.onChange`, and
plant-model settings that do not reconnect.

Topic shape fixed by the Fuuz dashboard parser: `acme/spartanburg/<area>/<device>/<metric>`. Sparkplug:
`spBv1.0/ACME-Spartanburg/<type>/<Shop>-GW[/<device>]`, devices `PL1 PL2 BIW-UB BIW-FR BIW-RS BIW-LINE
PT ED ED-OVEN BOOTH-BC BOOTH-CC TC-OVEN PAINT-LINE GA-LINE ANDON EOL-ALIGN EOL-ROLL EOL-BRAKE
EOL-WATER EOL OEE SHIFT ALARMS`; metric names are the same as the UNS metric paths.

## 5. Open questions

- Whether the Fuuz mqttClient decodes Sparkplug B protobuf; the UNS subscription carries everything.
- Real weld schedules (kA / ms) and paint booth windows from an OEM spec would replace the assumed values.
- Sequencing (PBS re-sequencing to the GA build plan) is FIFO here.
