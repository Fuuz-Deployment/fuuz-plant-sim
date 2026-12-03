# Sparkplug B 3.0 conformance (mqtt-factory, mqtt-auto-plant)

Checks the Sparkplug edge nodes of `apps/mqtt-factory` and `apps/mqtt-auto-plant` (which reuses the
factory's edge node) against **Eclipse Sparkplug 3.0.0**. This suite is internal and is never shipped.

| File | What it does | Needs |
|---|---|---|
| `spec.test.mjs` | Runs each simulator in-process (`main()`) against a recording broker and checks the recorded traffic against the normative `[tck-id-…]` statements | nothing optional (aedes, mqtt, mqtt-packet and protobufjs are hoisted in `sims/node_modules`) |
| `tck.test.mjs` | Runs the official Eclipse Sparkplug TCK (Edge Node profile) headless in HiveMQ CE (Docker) against mqtt-factory | Docker. It downloads the TCK zip into `../.cache/sparkplug/` on first run and skips with a reason if Docker or the download is missing |
| `lib.mjs` | Spec loader (with SHA-256 check), `Checker`, the recording brokers (aedes for 3.1.1, a small mqtt-packet server for 5.0) and the per-session edge-node walker | |

```sh
cd sims
node --test conformance/sparkplug/spec.test.mjs     # ~25 s
node --test conformance/sparkplug/tck.test.mjs      # ~50 s plus the first image pull; TCK_KEEP_LOG=1 saves the HiveMQ log in .cache/sparkplug/
```

## Sources

The `specs/sparkplug/` folder holds the specification chapters these tests cite: `Sparkplug_2_Principles.adoc`,
`_4_Topics`, `_5_Operational_Behavior` and `_6_Payloads`, plus `LICENSE` (EPL-2.0) and `NOTICE`. They come from
github.com/eclipse-sparkplug/sparkplug at tag `v3.0.0`, commit `8b76877131203e88eaa9f5415e6a55f1a8470d74`, and the
hashes in `lib.mjs` (`SPEC_FILES`) are the SHA-256 of the upstream LF blobs.

`loadSpec()` normalizes CRLF, checks every hash and then parses each
`[tck-testable tck-id-X]#…[tck-id-X] text*#` anchor. It finds 278 statements. Every assertion goes through
`Checker.check(id, …)`, which throws if the id is not in the vendored text, and a failure prints the
statement, the file and the line. Ids therefore cannot drift from the spec.

Payloads are decoded with protobufjs and the Eclipse Tahu `sparkplug_b.proto` that `apps/mqtt-factory/proto` already
vendors, not with the simulator's own codec.

The TCK is **not** vendored: its license is the Eclipse Foundation TCK License (`eftckl-v10` in the zip), which
does not allow it. It is cached in `.cache/sparkplug/`:

- `https://download.eclipse.org/sparkplug/3.0.0/Eclipse-Sparkplug-TCK-3.0.0.zip`, SHA-256
  `a70b2c2f00d67ac714eadd5ac50f6241e0efa26036d95ca8ec667d491021b86b`. The test checks this hash.
- The extension inside it (`SparkplugTCK/hivemq-extension/sparkplug-tck-3.0.0.zip`) has SHA-256
  `92b9d7177f2f5a4af7390679218a23633e1dd71c89ef7d39fac62a687c2959c2`.
- The broker is `hivemq/hivemq-ce:2024.1@sha256:ffc3c9e162ce2f44512224d8c936679ef2b20c365c537555b90def5bf413468f`
  (official Docker Hub image, pinned by digest). The extension is copied into the container with `docker cp`,
  so no bind mount is needed.

## What `spec.test.mjs` covers

The walker (`validateEdgeNodes`) splits the log into edge-node sessions by CONNECT, using the Will topic
`spBv1.0/<group>/NDEATH/<edge>`. For each session it checks:

- **CONNECT**
  - Will present, with the NDEATH topic, QoS 1 and retain false.
  - The Will payload is protobuf and carries only `bdSeq` (Int64, no seq).
  - bdSeq is +1 per CONNECT, modulo 256.
  - Clean Session (3.1.1), or Clean Start with Session Expiry 0 (5.0).
- **Subscriptions**: NCMD at QoS 1 before the NBIRTH, and DCMD covering every device.
- **NBIRTH**
  - QoS 0, retain false, seq 0 and a payload timestamp.
  - `bdSeq` equals the Will's value, including on a rebirth.
  - `Node Control/Rebirth` is Boolean, false and has no alias.
  - Every metric has a name, datatype, value or is_null, and a timestamp.
  - Aliases are unique across the node, and an aliased metric also has a name.
  - Template definitions appear only in the NBIRTH and have `is_definition` set and no `template_ref`.
  - Properties: Quality is Int32 with a value of 0, 192 or 500, and the key and value counts match.
  - DataSets: the column, type and `num_of_columns` counts agree.
- **DBIRTH**
  - Only after the NBIRTH, and before any DATA in the birth sequence.
  - seq is +1, with QoS 0 and retain false.
  - The same metric rules as the NBIRTH apply.
  - Template instances reference a defined template and list all of its members.
- **NDATA / DDATA**
  - seq +1 (wrapping 255 → 0), QoS 0, retain false and a timestamp.
  - Never before the birth, or after the device's DDEATH.
  - Every metric was in the birth.
  - Alias only (no name) when the birth defined aliases, otherwise a name.
  - A timestamp on every metric, and no datatype.
  - Each metric's values are in chronological order.
- **DDEATH**: seq +1, QoS 0 and retain false.
- **NDEATH**: no seq, a single `bdSeq` metric equal to the session's value.
- **Topics**: namespace `spBv1.0`, a `device_id` only on D-messages, and no `+ / #` in IDs.

The scenarios add the statements that need an action:

- **mqtt-factory, factory-10, MQTT 3.1.1**
  - Birth sequences.
  - NDATA from alarms.
  - Four rounds of `NCMD Node Control/Rebirth`, landed at different points of a 150 ms cycle
    (rebirth-action-1/2/3).
  - DDEATH and DBIRTH for a device taken offline, including a store-and-forward burst while it is dead.
  - A seq wrap past 255, using a 70-point historical burst.
  - A dropped connection: the broker delivers the Will, and the reconnect uses bdSeq+1.
  - A clean stop: one NDEATH from the node before the close.
- **mqtt-factory with `primaryHostId`**
  - No births before the configured host's STATE is online. Another host id, or `online:false`, does not
    trigger births.
  - An older offline STATE is ignored.
  - A newer offline STATE gives NDEATH, then disconnect, then a reconnect with no births until the host is
    online again.
- **mqtt-factory over MQTT 5.0 with aliases off**: Clean Start, Session Expiry 0, named DATA metrics, and on a
  clean stop an NDEATH followed by DISCONNECT with reason 0x04.
- **mqtt-auto-plant**: births, periodic and on-change DDATA, rebirths while on-change DDATA flows, and a clean
  stop.

Not covered: host-application statements (the simulators are edge nodes only), NCMD/DCMD *content* rules
(those are the host's to follow), multiple MQTT servers (the simulator has one broker URL), and the SHOULDs
listed below.

## The TCK run (`tck.test.mjs`)

The TCK extension is driven over MQTT, not through its web console. The test publishes
`NEW_TEST edge <Test> <hostId> <group> <edge> <device…>` and `END_TEST` on `SPARKPLUG_TCK/TEST_CONTROL`, then
reads the summary from `SPARKPLUG_TCK/RESULT`. The TCK plays the Host Application itself (STATE, NCMD).

Six of the seven Edge-profile tests run against mqtt-factory's `Molding-GW`, which has 4 IMMs, templates, a
DataSet and properties:

| TCK test | What the harness does |
|---|---|
| `SessionEstablishmentTest` | Starts the simulator with the primary host set |
| `SendDataTest` | Runs the simulator and raises an alarm, so there is an NDATA |
| `SendComplexDataTest` | Runs the simulator, then sends END_TEST after 8 s |
| `ReceiveCommandTest` | Runs the simulator; the TCK sends the rebirth |
| `SessionTerminationTest` | Takes a device offline (DDEATH), then stops the simulator cleanly |
| `PrimaryHostTest` | Runs the simulator with `primaryHostId`; the TCK cycles STATE |

`MultipleBrokerTest` is not run because it needs a second MQTT server and an edge node that fails over
between servers. The simulator has one broker URL.

Two TCK constraints shape the setup:

- During a test, the edge node under test must be the only client that connects. A CONNECT with any other
  Will fails `will-message-topic`, and the TCK Monitor's maps are not thread-safe across concurrent
  publishers (it threw ConcurrentModificationException and NPE with all of factory-10 connected). The
  harness therefore disables every other device's styles and turns UNS off.
- The TCK tracks bdSeq across tests, so the run keeps one config file. That way the persisted bdSeq carries on
  the way the simulator is designed to.

The run uses `publishMode: 'changed'` (report by exception).

**Result:** all six tests pass. Across them the TCK reported 166 assertions: 153 PASS, 11 NOT EXECUTED and
2 FAIL, both of them waived. One disagreement between the TCK and the spec is waived and is listed
in `TCK_VS_SPEC`. TCK 3.0.0 `Utils.hasValue()` requires `long_value` for **UInt32**, but spec § 6.4.16
(Basic Types) maps UInt32 to the protobuf `uint32` field, which is `int_value`. The simulator follows the spec.
This makes `topics-dbirth-metrics` and `operational-behavior-data-publish-dbirth-values` FAIL in
SessionEstablishmentTest. `spec.test.mjs` checks those statements against the spec text.

Several tests report "PASS but INCOMPLETE" because some assertions are NOT EXECUTED: optional features the
simulator does not use, or checks that need operator actions outside these scenarios.

## Findings and changes to the simulators

Fixed in `apps/mqtt-factory`. Both apps' `npm test -w` suites still pass.

1. **`tck-id-payloads-ndeath-will-message-publisher-disconnect-mqtt50`**: with `mqttVersion: 5`, the clean
   DISCONNECT had reason 0. It now carries 0x04, Disconnect with Will Message (`sparkplug-node.mjs` `stop()`,
   and `conn.mjs` `end()` takes the DISCONNECT fields). The explicit NDEATH before the DISCONNECT is kept, so
   a 5.0 host can see the NDEATH twice with the same bdSeq.
2. **`tck-id-payloads-ddata-order` / `tck-id-operational-behavior-device-ddeath`**: `Sim_HistoricalBurst`
   published DDATA for a device after its DDEATH (Sim_DeviceOffline). Offline devices are now skipped, and the
   burst stops if a rebirth starts.
3. **`tck-id-operational-behavior-data-commands-rebirth-action-1/2`, `tck-id-payloads-ddata-order`**: an NCMD
   Rebirth started `birth()` outside the factory's serial queue, so a publish cycle in progress could interleave
   DDATA into the new NBIRTH/DBIRTH sequence. Those DDATA could use aliases that were not yet born. Now
   `born = false` is set at once, the data loop checks it per device, and the birth runs in the serial queue.
   This was found by review; the race window is a few microseconds and the recorder did not reproduce it.
4. **`tck-id-payloads-metric-datatype-not-req`** (SHOULD NOT): with aliases off, Template and DataSet metrics in
   DDATA carried `datatype`. They no longer do. The `Sim_HistoricalBurst` filter, which relied on that field,
   now tests `template_value` / `dataset_value`.

Left as is:

- **`tck-id-principles-rbe-recommended`** and **`…-data-publish-nbirth-change` / `…-dbirth-change`** (SHOULD):
  the default `publishMode: 'all'` republishes unchanged metrics every interval. This is by design, and
  `'changed'` exists.
- **`tck-id-payloads-alias-birth-requirement`**: when aliases are on, the NBIRTH's bdSeq, `Node Control/*`,
  `Properties/*` and template-definition metrics have a name but no alias, while other metrics have both.
  The spec says "NBIRTH and DBIRTH messages MUST include both a metric name and alias" and also forbids an
  alias on `Node Control/Rebirth`. The TCK reads it as "an aliased metric must also have a name", and so does
  this suite. These metrics are never sent in DATA, so this is ambiguous and left alone.
- **`tck-id-payloads-dbirth-order`** for devices whose metric set changes mid-session (tag added or removed):
  the simulator sends DDEATH and then DBIRTH after DATA has started, without a new NBIRTH. The spec's own
  wording about devices coming online later makes this ambiguous. It is not exercised here.
- Template **definition** member metrics in the NBIRTH have no `timestamp`. It is unclear whether
  `tck-id-payloads-name-birth-data-requirement` applies to members of a definition; the TCK does not flag it.
