# modbus-distillery: research and design

A Kentucky bourbon distillery (ACME Distilling, Bardstown) behind one PLC that is a Modbus TCP
server. Each number below is marked **[C:Sn]** (confirmed by source n), **[C-partial:Sn]**
(the source gives a range or one distillery's practice, and the value is chosen inside it) or
**[A]** (assumed or engineering judgement, plausible but not sourced).

## 1. Sources

| # | Source | Used for |
|---|---|---|
| S1 | Jim Beam, "Our Bourbon Making" (jimbeam.com/our-story/bourbon-process) | cook steps, low wines ~125 proof, doubler, high wines |
| S2 | Heaven Hill, Bernheim distillery tour (heavenhilldistillery.com/bernheim-distillery-3d-tour/) | cookers, fermentation "several days", distiller's beer ~10 % |
| S3 | Four Roses, "Our process" (fourrosesbourbon.com/our-process) | cooking order and temperatures (corn first and hottest, then rye and malt at lower steps) |
| S4 | AIChE CEP, "The Chemistry of Bourbon" (Aug 2021, aiche.org/resources/publications/cep/2021/august/chemistry-bourbon) | corn cook ~210–220 °F, rye/malt 145–160 °F, fermentation chemistry |
| S5 | PMC review of whiskey fermentation (pmc.ncbi.nlm.nih.gov/articles/PMC9914533) | 3–4 day fermentation, distiller's beer 6–10 % ABV |
| S6 | 27 CFR 5.143 (Cornell LII law.cornell.edu/cfr/text/27/5.143; eCFR part 5 subpart I) and the TTB Dec-2024 final rule (Federal Register 2024-29938) | bourbon: ≥ 51 % corn, distilled ≤ 160 proof, entered into new charred oak at ≤ 125 proof, bottled ≥ 80 proof |
| S7 | Kentucky Distillers' Association glossary (kybourbon.com/home/glossary/); Distillery Trail, "What is the Angel's Share?" | rickhouse, angel's share 3–5 %/yr (about 4 % average, up to 10 % in year one) |
| S8 | industrialmonitordirect.com knowledge-base notes on AutomationDirect Productivity Modbus (P2-550 unit id, Productivity 1000/2000/3000 float word order, Modbus server settings in Project Properties) | controller behavior. This is a third-party blog, it contradicts itself on the default word order, and it is not AutomationDirect documentation. |
| S9 | Modbus Application Protocol Specification V1.1b3 (modbus.org) | function codes, quantity limits, exception codes |

## 2. Process design

### 2.1 Mash bill and cook

- Bourbon needs ≥ 51 % corn [C:S6]. The mash bill here is 75 / 13 / 12 corn / rye / malt [A],
  a typical "low-rye" bill. It can be changed in setpoints HR 30–31.
- Corn is cooked first and hottest, around 210–220 °F (99–104 °C). Rye and malt are added as the
  mash cools in steps [C:S3,S4]. Here: corn cook 99 °C for 30 min, rye at 77 °C, malt at 64 °C
  [C-partial:S4 (rye/malt 145–160 °F = 63–71 °C)]. Strike water (water + backset, which is the
  sour-mash part) goes in at 66 °C [A].
- Step durations: fill 15 min, heat at 2 °C/min, corn hold 30 min, cool 1.5 °C/min, rye rest 15 min,
  malt rest 20 min, transfer 30 min. The total is about 2.6 h [A].
- 12 000 kg of grain per cook (about 472 bu at 25.4 kg/bu) at 4.2 L of mash per kg gives about
  50 400 L. That is about 26 gal of mash per bushel [A, in line with common 25–35 gal/bu].
- Mash gravity after conversion is about 1.062 (± 0.0025 per batch) [A]. It is chosen so that
  full attenuation gives about 8.3 % ABV [C-partial:S5 6–10 %, S2 ~10 %].

### 2.2 Fermentation (FV1..FV6, 60 000 L)

- Fermentation takes 72 h (setpoint) [C-partial:S5 3–4 days, S2 "several days"].
- Attenuation follows a normalized logistic with its midpoint at 0.3·H and width 0.08·H, and a lag
  phase (state Pitched) for the first 0.06·H [A]. Final gravity is 0.998–1.0015 [A].
  ABV = (OG − SG) × 131.25 [standard homebrew/brewing approximation, A].
- Heat: about 20 °C adiabatic rise for a full fermentation (about 560 kJ/kg of sugar on about 150 g/L
  of sugar) [A, textbook order of magnitude]. Losses to 22 °C have tau 80 h. Jacket cooling is
  proportional and removes up to 1.5 °C/h, holding 32 °C. The pitch temperature is 25 °C [A].
  Bourbon fermenters typically run warm, high 80s–90s °F; the 34 °C alarm is [A].
- CO2 kg/h = 0.956 × ethanol kg/h (stoichiometry 44/46) [C, chemistry]. pH falls from 5.3 to 4.3
  [A, typical sour mash].
- After Complete, a fermenter drops to the beer well (80 000 L) at 500 L/min only when the whole
  batch fits. CIP then takes 90 min [A].
- With 6 fermenters and about 76 h per cycle, a cook happens roughly every 13–14 h. The beer still
  runs at 64 L/min to match [A, mass balance checked in a simulated week].

### 2.3 Beer still (column)

- The beer still strips all the alcohol. Low wines come off at about 125 proof [C:S1]. Here the
  value is 125 ± 2 proof, a slow random walk [A].
- Steam is 300 kg/h base + 15 kg/h per L/min of beer [A]. The column top is 84 °C, close to the
  boiling point of a 62 % vapour [A]. The base is 102 °C and column ΔP is 18 kPa at design feed [A].
- The still trips (state 3) on a feed pump trip, an E-stop or steam below 6.5 bar. When restarted it
  warms up for 10 min [A].

### 2.4 Doubler (pot) and cuts

- The doubler redistils the low wines into high wine (≤ 160 proof by law [C:S6]; "high wine"
  [C:S1]).
- Charge: 4 000 L of low wines + 1 500 L of water (setting) [A]. This keeps the pot about 45 % ABV
  so that the distillate volume never exceeds the charge.
- Pot temperature is the boiling point of the pot liquid, interpolated from approximate
  ethanol-water VLE values (100 °C at 0 %, 92 °C at 10 %, 85 °C at 30 %, 81.5 °C at 60 %) [A,
  textbook].
- The distillate ABV is a run curve against the fraction of the charge's alcohol already distilled:
  81 → 75 % (first 3 %), → 63 % at 82 %, then falling steeply to 5 % [A]. Cuts are made on the
  spirit-safe ABV crossing the setpoints: heads → hearts at 74 %, hearts → tails at 63 %, end at
  10 % [A; scotch/pot-still practice is similar]. Hearts average about 69 % ABV (138 proof),
  under the 160-proof limit.
- Distillate flow is 20 L/min [A]. Heads and tails (feints) go back to the low wine tank, as most
  bourbon distilleries recycle feints [C-partial:S1].
- The spirit safe temperature is cooling water + 2 °C while it flows. Above 30 °C an alarm is
  raised, and above 32 °C the steam is throttled to 60 % [A].

### 2.5 Spirit receiver, excise counters

- Proof gallons: PG = wine gallons × proof / 100, so 1 LPA = 2 / 3.7854 = 0.528 PG [C, TTB
  definition]. Reports give PG today (resets at midnight, plant clock UTC−5) and an excise-style
  cumulative PG produced counter (uint32) [A].

### 2.6 Barrel filling and rickhouse

- Entry proof is 120, and an alarm fires above 125 [C:S6 for the limit; 120 is A]. Barrels are
  53 US gal (200.6 L) [C-partial:S7, the industry-standard barrel]. Fill at 100 L/min, then 1 min to
  weigh, bung and stencil [A]. Net weight = 200.6 L × density (about 0.91 at 60 % ABV), about
  182 kg [A].
- Inventory starts at 38 000 barrels, an average age of 4.6 y and an oldest barrel of 12.4 y [A].
  PG in bond starts at 38 000 × 63.6 PG × 0.84 [A].
- Angel's share: 4 %/yr at 14 °C, +3 % (relative) per °C [C-partial:S7 3–5 %/yr]. PG in bond
  decays continuously.
- Rickhouse temperature = 14 + 12·sin(season) + 2.5·sin(day) °C, and the top floor is 6 °C hotter
  [A, unheated metal-clad Kentucky rickhouse]. RH is a random walk around 64 %.

### 2.7 Bottling

- The line runs 750 mL bottles at 60 bpm (setpoint; a craft-scale line sized to about 60 barrels a day) [A]. Bottling proof is 90 (45 %) [C-partial:S6
  ≥ 80 proof]. Fill is N(750.6, 0.9) mL and a bottle is rejected outside 748–753.5 mL. Label
  rejects are 0.4 %, cap rejects 0.15 %, cases are 12 [A].
- OEE = availability (run / planned time) × performance (bottles / (target × run time)) ×
  quality (good / total), per 8 h shift [C, standard OEE definition]. Micro-stops are a labeler jam
  (70 %) or capper fault (30 %) with MTBF 45 min and 1–5 min to clear [A].
- Barrels are dumped one a minute while the dump tank is below 25 %. Each barrel's LPA is reduced
  to bottling proof [A].

### 2.8 Utilities

- Steam header 9.8 bar (walk 8.8–10.6) [A]. The process needs at least 6.5 bar and the alarm is at
  7.0 bar [A]. Cooling water supply is 22.5 °C (walk 19–26) [A].

## 3. Controller and Modbus server

- **Controller:** AutomationDirect Productivity2000, P2-622 CPU (built-in Ethernet, Modbus TCP
  server on 502) [C-partial:S8; the model choice is A]. Productivity Suite maps tags to Modbus
  addresses in the tag database. Clients and Productivity Suite show 1-based 6-digit addresses
  (000001 coils, 100001 discrete inputs, 300001 input registers, 400001 holding registers).
  The wire and this simulator use 0-based addresses [C:S9].
- **Unit id:** the built-in server answers whatever unit id the client sends and echoes it
  [C-partial:S8]. Here that is `unitIdPolicy: any`. `strict` is offered for gateway testing.
- **32-bit word order:** Productivity exposes a word-swap choice in its Modbus server settings
  [C-partial:S8]. Sources disagree on the default, so this simulator defaults to **low word first
  (CDAB)** as the Fuuz dashboard expects (arr[i] = low word). It is a setting, and can also be set
  per tag.
- **Function codes:** 1, 2, 3, 4, 5, 6, 15, 16. Every other code gets exception 01 [C:S9 for the
  codes; which codes this PLC supports is A]. Quantity limits are 2000 bits / 125 registers for
  reads and 1968 / 123 for writes [C:S9].
- **Exception codes** [C:S9 definitions; when each is used is A]: 01 illegal function. 02 illegal
  data address: beyond 65535, past the end of a table's map, a write to an unmapped address, or a
  write to a read-only tag. 03 illegal data value: bad quantity or byte count, a coil value other
  than FF00/0000, a non-finite float, or a setpoint outside its range. The whole request is
  refused and nothing is written. 04 server device failure (only from the protocol-error fault).
- **Partial writes** [A]: a write that covers only some registers of a multi-register value (one
  word of a float32, part of a string) is merged with the current words by default
  (`partialWrite: merge`). `partialWrite: exception` refuses it with 02, and nothing is written.
- **Rejected writes** are logged rate-limited: the first per register and exception code at once
  (protocol log and console), the rest as one summary line every 10 s.
- Connections: up to 8 (setting). When the limit is reached the oldest connection is closed [A].

## 4. Tag address model

`address = { table: coil|discrete|input|holding, address: 0-based, type: bool|int16|uint16|int32|
uint32|float32|string, length (characters, strings), wordOrder ('' | lowFirst | highFirst), scale
(integer types) }`. Arrays fill consecutive addresses. The core runs `validateAddress` for every tag
and refuses wrong types, missing string lengths, ranges past 65535 and **overlaps with any other tag
in the same table** (HTTP 400 on the API). The full map is in README.md.

## 5. Open questions

1. Productivity2000's actual default word order and its exception for a write to a read-only tag
   (02 vs 04). Check against a real P2-622 or the Productivity Suite help.
2. Whether a real Productivity server answers reads of addresses between mapped tags with 02. Here
   gaps read 0 (`range`). `exception` is available.
3. Doubler run-curve shapes vary by distillery. Real cut points are proprietary.
