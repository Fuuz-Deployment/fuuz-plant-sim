# SAP ECC → Fuuz package (`simsSapEcc`)

Six System flows that read and write ECC objects with real BAPI calls, in two variants over the same calls.

**The package (0.4.0 and later) ships the HTTP variant only.** The gateway's sapRfc driver does not install today, and a
device linked to it makes the gateway reinstall drivers and resync about every 2 seconds, which drops the HTTP device's
calls too. `SAP_ECC_RFC=1 node build.mjs` (or `build({ rfc: true })`) builds the RFC variant back in for when it does.

```
HTTP variant (runs today)
  Fuuz System flow ── HTTPRequest ──▶ HTTP Client simsSapEccSoap ──▶ ECC ICF /sap/bc/soap/rfc   (RFC over SOAP)
                                       http://host.docker.internal:8121 Basic auth, sap-client=100

SAP RFC variant (later)
  Fuuz System flow ── remoteSystemCallCall ──▶ SAP RFC simsSapEcc (gateway sapRfc driver) ──▶ ECC, RFC
```

Both point at the simulator; for a real ECC change the device's address and logon. The HTTP variant needs only
the ECC's `/sap/bc/soap/rfc` service active in SICF and an RFC user with the BAPI authorizations.

| Record | Ids |
|---|---|
| Devices | `simsSapEccSoap` (HTTP Client, base URL `http://host.docker.internal:8121`, default headers `Authorization: Basic …`, `Content-Type: text/xml`), `simsSapEcc` (SAP RFC, user `RFC_FUUZ`, client `100`, system number `21`, host `host.docker.internal`, language `EN`) |
| Gateway links | `sims-gateway.simsSapEccSoap`, `sims-gateway.simsSapEcc` |
| Module | `simsSapEcc` (group `plantSimulators`) |
| Flows (System), HTTP | `simsSapEccSoapCall`, `simsSapEccSoapOrderList`, `simsSapEccSoapOrderDetail`, `simsSapEccSoapStock`, `simsSapEccSoapConfirm`, `simsSapEccSoapGoodsReceipt` |
| Flows (System), samples | `simsSapEccSampleP01…P07`, `simsSapEccSampleN01…N07`, `simsSapEccSampleSuite` (see below) |
| Flows (System), SAP RFC | `simsSapEccCall`, `simsSapEccOrderList`, `simsSapEccOrderDetail`, `simsSapEccStock`, `simsSapEccConfirm`, `simsSapEccGoodsReceipt` |

## The flows

Call them from a screen, another flow or the API with a request payload; each answers `{ data: … }`. An error the
flow cannot turn into BAPI messages (logon, unknown function, SAP not reachable) comes back as
`{ ok: false, error }`. When the answer to a commit, or to any call of `…Call`, never came, it is
`{ ok: false, outcome: "unknown", error }`: SAP may have posted it, so check SAP before you send it again.

| Flow (HTTP / SAP RFC) | Input | Calls | Returns |
|---|---|---|---|
| `…Call` | `{ functionName, parameters, commit? }` | any function module (with `commit`, + `BAPI_TRANSACTION_COMMIT` in the same session, or `_ROLLBACK` when its `RETURN` holds an `E` or `A`) | the result (SOAP: the response as JSON, `fault` for exceptions), messages, `committed` |
| `…OrderList` | `{ plant?, material?, status? }` | `BAPI_PRODORD_GET_LIST` | orders with quantities, dates, status list |
| `…OrderDetail` | `{ order }` | `BAPI_PRODORD_GET_DETAIL` (header, item, operations, components) | the order |
| `…Stock` | `{ plant?, material?, storageLocation? }` | `RFC_READ_TABLE` on `MARD` | stock per storage location |
| `…Confirm` | `{ order, operation, yield, scrap?, final?, text?, testRun? }` | `BAPI_PRODORDCONF_CREATE_TT`, then `BAPI_TRANSACTION_COMMIT` or `_ROLLBACK` | confirmation number and counter, messages, `committed` |
| `…GoodsReceipt` | `{ order, quantity, storageLocation?, final?, reference? }` | `BAPI_PRODORD_GET_DETAIL`, `BAPI_GOODSMVT_CREATE` (101, `MVT_IND F`), then commit or rollback | material document, messages, `committed` |

Order, material and operation numbers get their leading zeros (`1000003` → `000001000003`, operation `10` →
`0010`). BAPI messages come back as `messages: [{ type, id, number, message }]`; `ok` is false when any is `E`
or `A`.

**How the HTTP flows work.** One transform builds the SOAP envelopes and calls the device once per function
module; for a write it sends `BAPI_TRANSACTION_COMMIT` (or `_ROLLBACK` when the BAPI reported an error) with the
`sap-contextid` cookie from the BAPI's reply, so both run in one SAP session and LUW. It wraps the raw replies into
one XML document, which an `xmlToJson` node (same xml2js options as `apps/mtconnect-cnc/fuuz`) parses and whose
output transform shapes the answer. The tests emulate that node with fast-xml-parser; xml2js should give the same
shape for these documents, but that is not proven until the flows run in a tenant.

**The SAP RFC variant needs a driver that keeps its connection** for the write flows. `sapRfc` 2026.9.1 opens a
connection per call, so the commit runs in an empty session and the confirmation or goods movement is lost
(the production order BAPIs commit themselves and are not affected). Each call sends `functionName` (what the
driver reads) and `remoteFunctionModuleName` (what the tenant's function schema requires); the device
configuration sets both `ahost` (the form's field) and `ashost` (what node-rfc reads).

## Sample BAPI flows (positive and negative tests)

Fourteen System flows show real BAPI calls over the HTTP variant, each with built-in sample input and an expected
outcome. Each answers `{ data: { case, kind, title, calls, expect, pass, result } }`, where `pass` says whether SAP
behaved as expected. A request payload overrides the sample input, so the same cases run against a real ECC with
that system's order and material numbers. `simsSapEccSampleSuite` runs all of them (an `executeFlow` node per
case) and answers `{ ok, passed, failed, total, failures, results }`.

| Flow | Calls | Expected |
|---|---|---|
| `simsSapEccSampleP01OrderList` | `BAPI_PRODORD_GET_LIST` | released orders of plant 1000 |
| `simsSapEccSampleP02OrderDetail` | `BAPI_PRODORD_GET_DETAIL` | order 1000003 with operations |
| `simsSapEccSampleP03MaterialDetail` | `BAPI_MATERIAL_GET_DETAIL` (generic call flow) | material 100001, no fault |
| `simsSapEccSampleP04Stock` | `RFC_READ_TABLE` on `MARD` | stock rows for 300007 |
| `simsSapEccSampleP05ConfirmTestRun` | `BAPI_PRODORDCONF_CREATE_TT` with `TESTRUN` | ok, nothing posted |
| `simsSapEccSampleP06Confirm` | `BAPI_PRODORDCONF_CREATE_TT`, `BAPI_TRANSACTION_COMMIT` | **posts** a confirmation |
| `simsSapEccSampleP07GoodsReceipt` | `BAPI_PRODORD_GET_DETAIL`, `BAPI_GOODSMVT_CREATE`, commit | **posts** a material document |
| `simsSapEccSampleN01OrderNotFound` | `BAPI_PRODORD_GET_DETAIL` | E message in RETURN |
| `simsSapEccSampleN02ConfirmNotReleased` | `BAPI_PRODORDCONF_CREATE_TT`, `BAPI_TRANSACTION_ROLLBACK` | order in CRTD refused, rolled back |
| `simsSapEccSampleN03UnknownFunction` | `Z_FUUZ_DOES_NOT_EXIST` | SOAP fault `FU_NOT_FOUND` |
| `simsSapEccSampleN04UnknownTable` | `RFC_READ_TABLE` | SOAP fault `TABLE_NOT_AVAILABLE` |
| `simsSapEccSampleN05ValueTooLong` | `BAPI_MATERIAL_GET_DETAIL` | SOAP fault (conversion error) |
| `simsSapEccSampleN06MissingParameter` | `BAPI_PRODORD_GET_DETAIL` without `NUMBER` | SOAP fault |
| `simsSapEccSampleN07GoodsReceiptNoOrder` | `BAPI_PRODORD_GET_DETAIL` only | not ok, no goods movement |

`test/samples.test.mjs` runs every sample flow against the simulator, checks that a broken expectation reports
`pass: false` and that an unreachable SAP goes down the catch path, and walks the suite flow node by node. The
`executeFlow` and `setContext` steps are emulated there; they are not proven until the suite runs in a tenant.

## Install

```powershell
node build.mjs                      # dist/fuuz-sap-ecc.json (password left as a placeholder)
node package.mjs [--emit <dir>]     # the Package Builder definition
node install.mjs                    # dry run
$env:SAP_ECC_RFC_PASSWORD="…"; node install.mjs --apply      # needs FUUZ_API_URL + FUUZ_API_KEY
node install.mjs --emit <dir>       # GraphQL documents for the API Explorer; fill in the password placeholders
```

The HTTP device's `Authorization` header is built from `device.user` and `SAP_ECC_RFC_PASSWORD` at install;
`--emit` leaves `Basic <base64 of RFC_FUUZ:SAP_ECC_RFC_PASSWORD>` for you to replace. The mutations were checked
against the mesIsa95 schema. Nothing is installed in a tenant yet.
