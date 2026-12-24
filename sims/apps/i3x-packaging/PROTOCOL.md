# i3X 1.0: what the simulator implements, and why

**Spec:** CESMII i3X **1.0** (final), GitHub release "1.0 Release", tag `1.0.0`, 2026-06-09; branch `1.0`
at 9ffc352 (2026-11-12), read 2026-11-29.
- Normative: [spec/IMPLEMENTATION_GUIDE.md](https://github.com/cesmii/i3X/blob/1.0/spec/IMPLEMENTATION_GUIDE.md)
- Companion: [spec/UNDERSTANDING_RELATIONSHIPS.md](https://github.com/cesmii/i3X/blob/1.0/spec/UNDERSTANDING_RELATIONSHIPS.md)
  (still uses pre-1.0 field names such as `typeId`; the guide wins)
- [CHANGELOG.md](https://github.com/cesmii/i3X/blob/1.0/CHANGELOG.md) (Beta → 1.0), the demo server (`demo/server`,
  FastAPI; live at https://api.i3x.dev/v1, generated OpenAPI at https://api.i3x.dev/v1/openapi.json, marked
  illustrative) and the conformance suite's reference mock (`conformance-tests/mock/server.js`) and validators.
- Earlier versions: `1.0-Beta` (2026-04-15), `Community-Preview` (2026-02-20). `vNext` (1.0.1 / 1.1.0) changes only
  the demo server so far.

## 1. Wire format

| Rule (guide) | Here |
|---|---|
| every endpoint under `{baseURL}/v1` | `settings.basePath`, default `/v1`; anything else → 404 envelope |
| success `{ success: true, result }` | yes, `/info` included (as the demo and OpenAPI do) |
| failure `{ success: false, responseDetail: { title, status, detail } }` (RFC 9457 style) | every error, including 404 for unknown routes (the demo answers FastAPI's bare `{detail}` there) |
| bulk `{ success, results: [{ success, elementId \| subscriptionId, result \| responseDetail }] }`, same order and length, HTTP 200 even when items fail | yes; `subscriptionId` key for `/subscriptions/list` and `/delete` |
| gzip when `Accept-Encoding: gzip`, SSE included | yes (SSE via a flushed gzip stream) |
| status codes 200, 206, 400, 401, 403, 404, 500, 501 | 403 for writes to read-only elements; 413 for bodies over 1 MB |
| auth on everything but `/info`, scheme not fixed | optional `Authorization: Bearer <token>` (`settings.authToken` / `I3X_AUTH_TOKEN`), as the conformance mock does; off by default on the private plant-floor network |
| no pagination | none |
| CORS | `*`, with preflight, so browser tools (i3X Explorer) work |

## 2. Endpoints

All of the 1.0 surface: `GET /info`, `GET /namespaces`, `GET /objecttypes` (+`namespaceUri`), `POST /objecttypes/query`,
`GET /relationshiptypes` (+`namespaceUri`), `POST /relationshiptypes/query`, `GET /objects` (`typeElementId`,
`includeMetadata`, `root`), `POST /objects/list`, `POST /objects/related` (`relationshipType`), `POST /objects/value`
(`maxDepth`), `PUT /objects/value`, `POST /objects/history`, `PUT /objects/history`, and the seven
subscription POSTs. `/info.capabilities` = `query.history: true`, `update.current: true`, `update.history: true`,
`subscribe.stream: true` (false when `settings.stream = refuse`, and `/subscriptions/stream` then answers 501).
`update.history` is false, and the PUT answers 501, with `settings.historyWrites = off`.

## 3. Address space

| i3X concept | Source in the config |
|---|---|
| Namespace | `settings.namespaces` + `https://cesmii.org/i3x` always (built-in relationship types, scalar types) |
| ObjectType | `settings.objectTypes`: `elementId, displayName, namespaceUri, sourceTypeId, version, schema`; `inherits` → `related: { relationshipType: 'InheritsFrom', types }`. Schemas are served **expanded** (base properties copied in, no `$ref`), nullable fields declared `["number","null"]`, as the guide asks |
| RelationshipType | built in: HasParent/HasChildren, HasComponent/ComponentOf, InheritsFrom/InheritedBy (i3X namespace); `settings.relationshipTypes` adds pairs (SuppliesTo/SuppliedBy, Monitors/MonitoredBy). Both directions always registered (`reverseOf`) |
| Object (non-leaf) | `settings.objects`: `elementId, displayName, typeElementId, parentId, isComposition, description, attribute?, relationships?` |
| Object (leaf) | each **tag**: `address.elementId` (default tag id), `parentId`, `attribute` (default tag id), `typeElementId` (default by data type: `analog-value-type`, `counter-type`, `discrete-value-type`, `text-value-type`). Leaf types have scalar schemas, so their `value` is a bare scalar |

Graph rules the server enforces when it builds the space:
- `parentId` always matches `HasParent`, and the parent lists the child in `HasChildren`. Roots have
  `parentId: null` and no `HasParent` (as the live demo; the guide's examples write `"/"`, which is not an elementId).
- **Components** (every leaf, and objects with an `attribute`, here the motor drives) additionally get
  `ComponentOf` ↔ `HasComponent`; their parent must be a composition. So a component is both a child (the tree can be
  built from `parentId` alone) and a component (what `maxDepth` follows). `maxDepth` never follows `HasChildren`.
- Graph relationships declared on one side get their reverse synthesized.
- `metadata.relationships`: `HasParent` and `ComponentOf` (always one target) as a string, the others as arrays
  (the guide's example form). `metadata.system` carries the sim's tag id, unit, data type and writability (vendor-opaque,
  as the guide allows). `isExtended` is always false (no `schemaExtensions`).
- An object whose type is missing points at a registered `UnknownType` (`{"type":"object"}`), per the guide.
- `objects/related` returns hierarchy edges as well as graph edges (the guide's "MUST synthesize" note), one entry per edge.

## 4. Values

VQT `{ value, quality, timestamp }`: quality one of `Good`, `GoodNoData`, `Bad`, `Uncertain`; timestamp RFC 3339 UTC
with `Z`. Pairing (guide + conformance validators): `null` only with `Bad` / `GoodNoData`; `Good` / `Uncertain` never
null; `Bad` / `GoodNoData` always null.

| Object | value | quality |
|---|---|---|
| leaf | the tag's value (float32 rounded to the tag's decimals, else 7 significant digits) | core `good` → Good, `uncertain` → Uncertain (value kept), `bad` → Bad (null); never sampled → GoodNoData |
| composition | `{ <attribute>: <component value> }`, nested for nested compositions (the filler's `mainDrive`), matching the type schema | Good when all components are Good, Bad (null) when all are Bad, else Uncertain; timestamp = newest component |
| organizational (enterprise, site, area, work cell) | null | GoodNoData |

`maxDepth`: 1 (default) → no `components`; 0 → all levels; N → N-1 more levels. `components` is keyed by child
elementId and nested (`components` inside a child that is itself a composition), the reading of "nested child values"
in the guide; the conformance mock flattens instead (both pass its validators). No server limit truncates, so no 206 here.

**Writes** (`PUT /objects/value`), a full value replace, per `settings.writeMode`:
- **`override` (default):** every leaf accepts a value. A writable tag (the filler speed set point) keeps it. A
  simulated tag takes it as a manual override and carries on from it at its next update. A composition's value is
  split into its components by attribute, recursively, so writing back a composition's own current value succeeds.
  The CESMII suite does exactly that with the first Good object it finds (UPD-01), and the guide does not limit which
  elements are writable.
- **`writable`:** only writable leaves. In a composition write, read-only parts must be unchanged, or the write is
  refused with 403.
- **Errors in both modes:** organizational objects → 403, unknown attributes → 400, missing `value.value` → 400.
  Everything is checked before anything is written. The sim stamps its own time; a supplied quality or timestamp is
  ignored.

**History** (`POST /objects/history`): an in-memory ring per element (leaf on every change; composition once per
change batch), trimmed to `historyMinutes` (120) and `historyMaxPoints` (7200); starts empty when the simulator starts.
`values` newest first (guide and demo). With `maxDepth` ≠ 1 a composition adds `components: { <childId>: { values } }`,
the demo's shape, since 1.0 leaves it undefined (`issues/history-components-shape-undefined.md`). `startTime` /
`endTime` required; reversed range is swapped. Objects that never hold data (enterprise, site, area, work cell)
answer one `GoodNoData` point for the range, as the guide asks of a server with no history for an element.

**History writes** (`PUT /objects/history`):
- Each update needs `value`, `quality` and an RFC 3339 UTC `timestamp`, with the null / quality pairing enforced.
- The record is created in the server's own in-memory history, or replaces the one at the same timestamp.
- A record older than the history kept (`historyMinutes`), or more than 60 s in the future, is refused per item with 400:
  the server would drop it at once, so it does not answer success for it.
- The history is the simulator's own, so nothing outside it is backdated. It is not durable across restarts.
- `historyWrites: off` → 501 and `capabilities.update.history: false`.

## 5. Subscriptions

| Rule (guide) | Here |
|---|---|
| `clientId` required on every call (400); another client's subscription is a 404, per item in bulk calls | yes |
| `POST /subscriptions` → `{ clientId, subscriptionId, displayName }` | UUID ids; `displayName` defaults to the subscriptionId (the guide's response table makes it a required string) |
| register: twice is fine, partial failure allowed; `maxDepth` kept per object | yes, listed in `monitoredObjects`; the current value is staged once on first register |
| updates | staged on every change of the object's own VQT (a composition changes when any component does) and carry `components` to the registered `maxDepth` |
| sync: drop batches ≤ `lastSequenceNumber`, `-1` clears everything, invalid values clear nothing; staged updates become ONE new batch with the next `sequenceNumber` (from 1); unacknowledged batches re-sent; `[]` when nothing | yes; "invalid" = anything but -1 or 0…highest issued (the vNext demo's rule) |
| queue overflow drops oldest, sync answers **206** "Updates dropped due to queue overflow" | `queueLimit` (1000) updates across staged + unacknowledged |
| sync while a stream is open fails | 400 (vNext demo and conformance mock) |
| stream: SSE `data: [ …updates ]` events, queued updates first, then at-most-once; one stream per subscription (a new one closes the old) | yes; `: keep-alive` comments every 15 s |
| TTL: no sync and no stream → deleted (404 after) | `subscriptionTtlS` (300), swept every 15 s |

## 6. Not implemented / differences
- No TLS (plant-floor network; put a proxy in front for HTTPS).
- No `schemaExtensions` / `isExtended: true` objects.
- History is not persisted across restarts and is not pre-filled.
- CESMII conformance CLI (`conformance-tests/bin/i3x-test.js`, branch `1.0`): **Full 1.0 Compliance**, 55-56 / 60
  passed, 0 failed (README).
