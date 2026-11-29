# i3x-packaging acceptance (run on the host, against the compose stack)

Start: `docker compose -f apps/i3x-packaging/docker-compose.yml up -d --build` (from sims/), or the root compose.
API: host `http://localhost:8071/v1`; on plant-floor `http://172.30.0.71:8000/v1` (`i3x-line3`). UI: `http://localhost:7071`.

## 1. Any HTTP client (curl / browser)
- [ ] `GET /v1/info` → `specVersion "1.0"`, capabilities as in PROTOCOL.md §2.
- [ ] `GET /v1/objects?root=true` → only `riverbend`; `GET /v1/objects?includeMetadata=true` lists ~88 objects with relationships.
- [ ] `POST /v1/objects/value {"elementIds":["cbus-l3"],"maxDepth":0}` → line KPIs; values change between calls.
- [ ] `POST /v1/objects/history` for `cbus-l3-filler-speed` over the last 10 minutes → newest first.
- [ ] `PUT /v1/objects/value` on `cbus-l3-filler-speed-setpoint` → the filler speed follows; on `cbus-l3-filler-speed` → accepted as an override (403 with Protocol settings → writeMode `writable`).
- [ ] Subscription: create, register `cbus-l3-filler`, sync twice with the returned `sequenceNumber`; `curl -N` the stream.
- [ ] UI → Faults → Comm loss: every leaf `Bad`/null; clear: Good again. Scenario "Line PLC offline" does the same for 90 s.

## 2. CESMII tools (where available)
- [x] CESMII conformance suite (`conformance-tests/bin/i3x-test.js` in github.com/cesmii/i3X, branch `1.0`) against
      `http://172.30.0.71:8000/v1`: **Full 1.0 Compliance**. 55 passed, 0 failed without auth; 56 passed, 1 warning
      (plain HTTP) with a bearer token.
- [ ] i3X Explorer (ACE Technologies) or the Python `i3X-Client`: browse the tree, read values, subscribe.

## 3. Fuuz gateway (HTTP Client driver)
- [ ] An HTTP Client device with base URL `http://i3x-line3:8000/v1`; `executeDeviceFunction HTTPRequest` with
      `{ type: 'POST', path: '/objects/value', data: { elementIds: ['cbus-l3'], maxDepth: 0 } }` returns the line.
- [ ] Same device: the sync loop in README "How Fuuz can consume it" returns only changes.

## Verified here (2026-11-29)
- CESMII conformance suite: Full 1.0 Compliance (above), run in the conformance image from fuuz-tools-i3x-server.
- `npm test`: 24 tests over real HTTP (discovery and graph consistency, bulk order, VQT rules on every object,
  maxDepth, history, writes, gzip, CORS, error envelopes, live tag edits, device and tag faults, bearer auth,
  subscriptions with ack / -1 / invalid sequence / overflow 206 / composition updates / SSE with gzip / single
  stream / TTL / stream refused 501; preset generation and validation).
- The image builds; `plant-sims-i3x-line3-1` runs healthy on plant-floor; `/v1/info`, `/v1/objects?root=true` and
  `/v1/objects/value` answer on host port 8071, and `GET /v1/objects?root=true` answers from inside the
  `plant-sim-gateway-1` container at `172.30.0.71:8000`.
- Not verified: any Fuuz flow, i3X Explorer.
