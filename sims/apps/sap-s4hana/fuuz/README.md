# Fuuz package: SAP S/4HANA over OData V2

System flows that read from and post to SAP S/4HANA through the released OData V2 APIs, with one **HTTP Client**
device. They run against the [sap-s4hana simulator](../README.md) and, with another address and logon, against a
real on-premise S/4HANA whose services are activated in `/IWFND/MAINT_SERVICE`.

| File | |
|---|---|
| [config.json](config.json) | tenant, gateway, module, device (baseUrl, client, user, plant, warehouse), package id and version |
| [build.mjs](build.mjs) | the device, the work flows; `node build.mjs` writes `dist/fuuz-sap-s4hana.json` |
| [samples.mjs](samples.mjs) | the sample flows and the suite |
| [package.mjs](package.mjs) | Package Builder definition; `node package.mjs` writes `dist/package-definition.json` (`--emit <dir>` adds GraphQL for the API Explorer) |

## Device

`simsSapS4`, driver `HTTPClient`, bound to `sims-gateway`. Configuration: `baseUrl`
`http://host.docker.internal:8123` (the simulator on the computer the gateway runs on) and the headers `Authorization: Basic …` (user `RFC_FUUZ`, the password from
`SAP_S4_PASSWORD` when you build for a tenant; `dist/` carries a placeholder) and `Accept: application/json`.
Like the sap-ecc package, the password lives in the device's headers and nowhere else.

## Flows

Every flow is `request -> try { call } catch { fail } -> response` and answers `{ data: … }`. An SAP error is
`{ ok: false, status, error: { code, message, details } }` (the code is SAP's message class and number); SAP not
reachable or a failed logon go down the catch path as `{ ok: false, error }`. A posting whose answer never came is
`{ ok: false, outcome: "unknown", error }`: SAP may have posted it, so check SAP before you send it again.

| Flow | Calls | Input |
|---|---|---|
| `simsSapS4Get` | GET anything | `{ service, path }` |
| `simsSapS4OrderList` | GET `A_ProductionOrder_2` + status | `{ plant?, material?, status? }` |
| `simsSapS4OrderDetail` | GET an order with item, operations, status | `{ order }` |
| `simsSapS4Stock` | GET `A_MatlStkInAcctMod` | `{ plant?, material?, storageLocation? }` |
| `simsSapS4Confirm` | POST `ProdnOrdConf2` | `{ order, operation, yield, scrap?, final?, text?, noGoodsMovements? }` |
| `simsSapS4GoodsMovement` | POST `A_MaterialDocumentHeader` + items | `{ movementType, material, quantity, storageLocation, plant?, order?, receivingStorageLocation?, costCenter?, unit? }` or `{ code?, items: [ … ] }` |
| `simsSapS4WarehouseTaskCreate` | POST `WarehouseTask` (+ `ConfirmWarehouseTaskExact`) | `{ product, quantity, sourceBin, destinationBin, delivery?, deliveryItem?, processType?, confirm? }` |
| `simsSapS4WarehouseTaskConfirm` | `ConfirmWarehouseTaskExact` / `…Product` | `{ task, item?, quantity?, destinationBin?, exceptionCode? }` |
| `simsSapS4PostGoodsIssue` | `PostGoodsIssue` | `{ delivery }` |

A change first GETs the service root with `x-csrf-token: Fetch`, then sends the token and the session cookie with
the POST (a warehouse task created and confirmed in one flow uses one token). Warnings from the `sap-message`
header come back as `messages`.

## Samples

`simsSapS4SampleP01` … `P07` (positive) and `N01` … `N07` (negative), each with built-in sample input (the
simulator's plant 1000 and warehouse 1010; a request payload overrides it) and its own check, answering
`{ case, kind, title, calls, expect, pass, result }`. `simsSapS4SampleSuite` runs all 14 and answers
`{ ok, passed, failed, total, failures, results }`. P05, P06 and P07 post data (a confirmation, a 311 transfer,
a confirmed warehouse task). The negative cases N04 to N07 check only the HTTP status, because their message
numbers are the simulator's own.

## Tests

`test/fuuz.test.mjs` and `test/samples.test.mjs` (in `npm test` of the app) evaluate every transform with JSONata,
with `$executeDeviceFunction` making real HTTP requests to the simulator, and walk the suite flow node by node.
