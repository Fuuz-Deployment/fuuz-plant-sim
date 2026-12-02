# SAP ECC → Fuuz package (`simsSapEcc`)

```
Fuuz System flow ──$executeDeviceFunction──▶ gateway plant-sim-gateway ──sapRfc driver (node-rfc)──▶ SAP ECC
   { functionName, parameters }                 device simsSapEcc                                   EC1 / client 100
```

One **SAP RFC** device on the gateway's `sapRfc` driver and six **System flows** that read and write ECC objects
with real BAPI calls. The flows build exactly the `{ functionName, parameters }` objects the driver's `call`
function takes, so they work unchanged against a real ECC: point the device's logon at it.

> **Not runnable yet.** The `sapRfc` driver shipped with gateway 2026.9.1 cannot load (its node-rfc binding is
> missing and the SAP NW RFC SDK is not in the image), and the simulator does not speak the RFC protocol yet.
> What is needed, and what you have to download from SAP, is in the shared notes (`sap-rfc-real-driver-path.md`)
> and in [../README.md](../README.md). The flows are tested against the simulator's ECC engine
> (`test/fuuz.test.mjs`), with the device call bound the way the driver would serve it.

| Record | Id |
|---|---|
| Device | `simsSapEcc`: driver `sapRfc`, user `RFC_FUUZ`, client `100`, system number `00`, host `172.30.0.121`, language `EN` |
| Gateway link | `plant-sim-gateway.simsSapEcc` |
| Module | `simsSapEcc` (group `plantSimulators`) |
| Flows (System) | `simsSapEccCall`, `simsSapEccOrderList`, `simsSapEccOrderDetail`, `simsSapEccStock`, `simsSapEccConfirm`, `simsSapEccGoodsReceipt` |

The device configuration sets both `ahost` (the driver form's field) and `ashost` (what node-rfc and the SDK read;
the driver passes the whole configuration through). Each call sends `functionName` (what the driver reads) and
`remoteFunctionModuleName` (what the tenant's function schema marks as required): another mismatch in the driver.

## The flows

Call them from a screen, another flow or the API with a request payload; each answers `{ data: … }`. An RFC error
(logon, unknown function, communication) comes back as `{ ok: false, error }`.

| Flow | Input | Calls | Returns |
|---|---|---|---|
| `simsSapEccCall` | `{ functionName, parameters, commit? }` | any function module (+ `BAPI_TRANSACTION_COMMIT`) | the driver result |
| `simsSapEccOrderList` | `{ plant?, material?, status? }` | `BAPI_PRODORD_GET_LIST` | orders with quantities, dates, status list |
| `simsSapEccOrderDetail` | `{ order }` | `BAPI_PRODORD_GET_DETAIL` (header, item, operations, components) | the order |
| `simsSapEccStock` | `{ plant?, material?, storageLocation? }` | `RFC_READ_TABLE` on `MARD` | stock per storage location |
| `simsSapEccConfirm` | `{ order, operation, yield, scrap?, final?, text?, testRun? }` | `BAPI_PRODORDCONF_CREATE_TT`, then `BAPI_TRANSACTION_COMMIT` or `_ROLLBACK` | confirmation number and counter, messages |
| `simsSapEccGoodsReceipt` | `{ order, quantity, storageLocation?, final?, reference? }` | `BAPI_PRODORD_GET_DETAIL`, `BAPI_GOODSMVT_CREATE` (101, `MVT_IND F`), then commit or rollback | material document, messages |

Order, material and operation numbers get their leading zeros (`1000003` → `000001000003`, operation `10` →
`0010`). BAPI messages come back as `messages: [{ type, id, number, message }]`; `ok` is false when any is `E` or
`A`.

**The write flows need a driver that keeps its connection.** They send the BAPI and `BAPI_TRANSACTION_COMMIT` as
two device calls, which is right for an RFC client that keeps one connection (node-rfc's default). `sapRfc`
2026.9.1 opens and closes a connection per call, so the commit runs in a new, empty session and the BAPI's work is
discarded, against the simulator and a real ECC alike. The flows still return the BAPI's messages, so the loss is
silent. `test/fuuz.test.mjs` shows both behaviours.

## Install

```powershell
node build.mjs                      # dist/fuuz-sap-ecc.json (password left as a placeholder)
node package.mjs [--emit <dir>]     # the Package Builder definition
node install.mjs                    # dry run
$env:SAP_ECC_RFC_PASSWORD="…"; node install.mjs --apply      # needs FUUZ_API_URL + FUUZ_API_KEY
node install.mjs --emit <dir>       # GraphQL documents for the API Explorer; fill in <SAP_ECC_RFC_PASSWORD>
```

The mutations were checked against the mesIsa95 schema. Nothing is installed in a tenant yet.
