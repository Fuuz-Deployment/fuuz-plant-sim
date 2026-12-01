# Conformance suite (internal)

Checks the simulators against **authoritative sources**: the standards bodies' specs and schemas, official test kits,
and vendor documents. Each app's own `npm test` checks the sim against independent client libraries. This suite asks a
different question: does the sim do what the spec or the device manual says?

Not an npm workspace, never copied into an image. Every source, with its exact revision, SHA-256 and licence, is listed
in [specs/SOURCES.md](specs/SOURCES.md). Sources that may be redistributed are vendored under `specs/`. Sources that may
not (vendor manuals, Modbus.org PDFs, the Atlas Copco appendices, the Sparkplug TCK) are not vendored. For those, the tests
encode only the facts they check, each with its document number, edition and section, table or page.

## Run

```sh
cd sims
node conformance/setup.mjs        # once: npm deps, Python venv (sims/.venv-test), pinned upstream checkouts
npm run conformance               # every area
node conformance/run.mjs i3x mtconnect   # some areas
```

A check that needs something missing (Docker, the Python venv, a cached upstream file) **skips with the reason**. It does not fail.
With Docker the full run takes about 6 minutes.

## Areas

| Area | Sims | Against | Notes |
|---|---|---|---|
| `sparkplug/` | mqtt-factory, mqtt-auto-plant | Sparkplug 3.0.0 spec: every `[tck-id-…]` statement is read from the vendored text; the official **Eclipse Sparkplug TCK** runs in HiveMQ CE (Docker) | The TCK's multiple-broker test can't run: the sims have one broker URL. Two TCK checks are waived because they contradict spec § 6.4.16 (UInt32 is `int_value`). See `sparkplug/README.md`. |
| `openprotocol/` | openprotocol-torque, and the Fuuz Open Protocol driver | Atlas Copco Open Protocol appendices (PF6000 2.8 Rev. 2, MT Focus 6000 9839 0732 01); cross-check against node-open-protocol (GPL-3.0, test tool only) | The base spec 9836 4415 01 is only on Atlas Copco's customer portal. `[OPS]` citations need checking against an official copy. |
| `i3x/` | i3x-packaging | CESMII i3X 1.0: implementation guide, OpenAPI, and **CESMII's own conformance suite** | The guide is normative where it and the OpenAPI disagree. |
| `mtconnect/` | mtconnect-cnc (Node agent and cppagent containers) | Official MTConnect XSDs 1.2 / 1.3 / 2.0, the SysML model (DataItem vocabulary by version), and cppagent's SHDR tokenizer | Haas presets copy a captured real probe, so its non-standard parts are listed in `waivers.mjs`. A waiver that stops matching fails the test. |
| `modbus/` | modbus-energy, ai-datacenter, modbus-fanuc-robot, modbus-distillery | Modbus Application Protocol V1.1b3 and the TCP/IP guide V1.0b; Schneider PM556x register list and Link150 guide; ABB FENA-01/-11/-21 manual | The ai-datacenter, distillery and robot maps have no vendor source, so only their protocol behaviour is checked. |

## Adding an area

1. Make `<area>/*.test.mjs`. Start the sim in-process like the app's own tests do.
2. Add every source to `specs/SOURCES.md`: URL, revision, licence, where it is vendored, SHA-256.
3. Cite the section, table or page in each check. Where a vendor document and the sim disagree and the document is clear, fix the
   sim. Where it is ambiguous, leave the sim, record the case (a waiver, `todo`, or the app's PROTOCOL.md) and say why.
