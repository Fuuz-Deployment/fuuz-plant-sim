# sap-ecc: SAP ECC 6.0 simulator

The first business-system simulator in the set. Instead of generating signals it **keeps master and
transactional data** (an ECC-style database that survives restarts) and exposes it through the real
**BAPI and RFC function module interfaces**: the same names, IMPORT / EXPORT / TABLES parameters,
structures, RETURN messages, LUW commit / rollback, enqueue locks and number ranges an integration
meets on a production ECC 6.0 system. Results come back exactly as node-rfc (the library under the
Fuuz gateway's `sapRfc` driver) returns them.

| | |
|---|---|
| Compose service | `sap-ecc`, `plant-floor` 172.30.0.121, hostname `sap-ecc` |
| RFC endpoint | `http://172.30.0.121:8000/rfc/v1` (host `:8121`) |
| Config UI, object browser | `http://localhost:7121` → **Live View** |
| System | SID `EC1`, client `100`, system number `00`, plant `1000` (Toledo brake plant) |
| RFC users | `RFC_FUUZ` (full) and `RFC_READ` (display only), password `Fuuz-Sim-1` (preset; `SAP_ECC_RFC_PASSWORD` overrides) |
| Database | SQLite, ECC table names, volume `sap-ecc-data` (`/data/ecc.sqlite`) |

```powershell
cd sims; docker compose -p plant-sims up -d --build sap-ecc
```

## Why HTTP, and how it maps to the gateway's SAP driver

The Fuuz gateway's `sapRfc` driver (2026.9.1) is a thin wrapper around SAP's node-rfc:
`call({ functionName, parameters, options })` opens a connection with the device configuration
(`user`, `passwd`, `ahost`, `sysnr`, `client`, `lang`), calls the function module, closes the
connection; `status()` opens and pings. There are no subscriptions. On the wire that is SAP's
proprietary RFC protocol through the SAP NetWeaver RFC SDK.

Two things block that path today, independent of this simulator:

1. **The shipped driver cannot load.** Its bundle replaced node-rfc's native binding
   (`../binding/sapnwrfc`) with a missing-module stub, and the image has no SAP NW RFC SDK, so
   requiring the driver throws `MODULE_NOT_FOUND`. It reaches no SAP system, real or simulated.
2. **The RFC protocol cannot be emulated without SAP's library** (and should not be
   reverse-engineered).

So for now the simulator speaks the driver's **call contract** over JSON/HTTP instead of RFC: a request
is the driver's `call()` argument plus the connection settings, the response is what node-rfc returns.
The integration target is the real `sapRfc` driver: the Fuuz package in [fuuz/](fuuz/README.md) uses it,
and becomes runnable once the driver is rebuilt with the SAP NW RFC SDK and the simulator gets an RFC
server front end on the same engine (an SDK-based WebSocket RFC server; both need the SDK, a licensed
SAP download).

Driver issues to report to the gateway team: the missing binding; the host setting is named `ahost`
where node-rfc / the SDK expect `ashost`; the tenant's `call` schema requires `remoteFunctionModuleName`
while the driver reads `functionName`; and a connection per `call()` means a BAPI and
`BAPI_TRANSACTION_COMMIT` sent as two calls can never share a LUW (see below), so the driver needs a
way to run several calls on one connection.

## Endpoint

| | |
|---|---|
| `POST /rfc/v1/call` | `{ connection, functionName, parameters, options }` → the node-rfc result object (EXPORT, CHANGING and TABLES parameters) |
| `POST /rfc/v1/batch` | `{ connection, calls: [{ functionName, parameters }], stopOnError }` → `{ results: [{ functionName, result } \| { functionName, error }], rolledBackRows }`: **one connection** for every call, like a node-rfc client kept open |
| `POST /rfc/v1/sessions` | `{ connection }` → `{ sessionId, idleTimeoutS }`; then `/call` with header `X-Rfc-Session: <id>` keeps one connection (and LUW) across requests; `DELETE /rfc/v1/sessions/<id>` closes it |
| `POST /rfc/v1/status` | `{ connection }` → `{ ok, message, info }`, the driver's `status()` (logon + `RFC_PING`) |
| `GET /rfc/v1/functions[/<name>]` | the function modules and their interfaces (also `RFC_GET_FUNCTION_INTERFACE`) |
| `GET /sap/public/ping` | `Server reached.` |

`connection` is the driver's configuration: `{ user, passwd, client, lang }` (`ashost` / `sysnr` are
the address you call). HTTP Basic auth plus a `sap-client` header (or `?sap-client=100`) works too.

Values follow node-rfc: CHAR trimmed on the right, NUMC as zero-padded strings, dates `YYYYMMDD`
(`00000000` initial), times `HHMMSS`, packed numbers (quantities, amounts) as **strings** with their
decimals (`"40.000"`), INT as numbers. Inputs are checked the same way: a number passed to a CHAR
field, a value longer than the field, an unknown parameter or field, a missing mandatory parameter
are refused before the function runs.

Errors are HTTP 4xx / 5xx with `{ error }` in node-rfc's shape:

| Situation | `name` / `key` | HTTP |
|---|---|---|
| Wrong user or password, unknown client, locked user (after 5 failed logons) | `RfcLibError` / `RFC_LOGON_FAILURE` | 401 |
| Unknown function module | `ABAPError` / `FU_NOT_FOUND` | 500 |
| Unknown parameter or field | `RfcLibError` / `RFC_INVALID_PARAMETER` | 400 |
| Wrong type, too long, bad date | `RfcLibError` / `RFC_CONVERSION_FAILURE` | 400 |
| Mandatory parameter missing | `ABAPError` / `CALL_FUNCTION_PARM_MISSING` | 500 |
| Classic exception (`RFC_READ_TABLE`, `CS_BOM_EXPL_MAT_V2`, `CSAP_MAT_BOM_READ`) | `ABAPError` / the exception name, e.g. `TABLE_NOT_AVAILABLE` | 500 |
| Application server stopped, protocol error fault | `RfcLibError` / `RFC_COMMUNICATION_FAILURE` | 503 |
| Session closed or timed out | `RFC_INVALID_HANDLE` | 410 |

BAPIs do not raise: they answer with a RETURN structure or table (`BAPIRET2`, `BAPIRET1` or the old
`BAPIRETURN`, whichever the real BAPI uses). Check `TYPE`: `E` or `A` means it failed, `S`, `I`, `W`
or blank means it worked. Message classes and numbers follow ECC conventions as far as known
(`M7 021` stock deficit, `M3 897` material locked, `BS 013` status active, `RU 100` confirmation
saved); treat them as informative and key on `TYPE`, as robust integrations do on a real system.

## LUWs: commit, rollback and what is lost

Every BAPI writes into its connection's **logical unit of work**. Nothing reaches the database until
`BAPI_TRANSACTION_COMMIT` runs **on the same connection**; `BAPI_TRANSACTION_ROLLBACK`, closing the
connection, or an idle session timing out discards it. Exactly as on ECC:

- `/rfc/v1/call` without a session is one connection per call, as the `sapRfc` driver does it. A
  `BAPI_PRODORD_CREATE` sent that way returns an order number and then **disappears**; a following
  `BAPI_TRANSACTION_COMMIT` call commits an empty LUW on a new connection. Use `/batch` or a session.
- Numbers are drawn when the BAPI runs (order `AUFTRAG`, material document `MATBELEG` per year,
  reservations, confirmations, routing numbers). A rolled-back LUW leaves a **gap**.
- `BAPI_TRANSACTION_COMMIT` with `WAIT = 'X'` reports an update termination in its RETURN; without
  `WAIT` the failure is silent and the data is gone (the *update failure rate* setting, preset
  `ecc-qas-unreliable` = 5%).
- Inside a LUW the caller sees its own changes (create, then release, in one batch); other
  connections see only committed data.

**Enqueue locks**: a BAPI that changes an order locks it (`ESORDER`) and a goods movement locks the
material's plant data (`EMMARCE`) until the LUW ends. Another connection then gets
`CO 469 Order … is already being processed by RFC_FUUZ` or `M3 897 The plant data of the material …
is locked by the user …`. The Live View can hold an order lock as a SAP GUI user (`PLANNER01` in CO02)
to test this from Fuuz.

## Function modules

| Function module | Use | Writes |
|---|---|---|
| `RFC_PING`, `STFC_CONNECTION`, `RFC_SYSTEM_INFO` | connection tests, system info (`RFCSI`) | |
| `RFC_GET_FUNCTION_INTERFACE` | parameter list of any of these | |
| `RFC_READ_TABLE` | rows of any table below: `QUERY_TABLE`, `FIELDS`, `OPTIONS` (Open SQL WHERE, 72-char lines), `DELIMITER`, `ROWSKIPS`, `ROWCOUNT`, `NO_DATA`; fixed-width `DATA-WA` with `FIELDS` offsets and lengths; exceptions `TABLE_NOT_AVAILABLE`, `FIELD_NOT_VALID`, `OPTION_NOT_VALID`, `DATA_BUFFER_EXCEEDED` (row wider than 512) | |
| `BAPI_MATERIAL_GET_DETAIL` | `MATERIAL_GENERAL_DATA`, `MATERIALPLANTDATA`, `MATERIALVALUATIONDATA`, `RETURN` (`BAPIRETURN`) | |
| `BAPI_MATERIAL_GETLIST` | `MATNRSELECTION`, `MATERIALSHORTDESCSEL`, `PLANTSELECTION` ranges → `MATNRLIST` | |
| `CSAP_MAT_BOM_READ` | `T_STKO`, `T_STPO` (external formats: quantities as text, dates `MM/DD/YYYY`), exception `ERROR` | |
| `CS_BOM_EXPL_MAT_V2` | single / multi-level (`MEHRS = 'X'`) explosion for `EMENG`: `TOPMAT`, `STB` (level, path, quantities), `MATCAT` | |
| `BAPI_PRODORD_GET_LIST` | order headers by order, material, plant, order type, MRP controller, scheduler ranges | |
| `BAPI_PRODORD_GET_DETAIL` | `HEADER`, `POSITION`, `SEQUENCE`, `OPERATION`, `COMPONENT`, **only those flagged in `ORDER_OBJECTS`** | |
| `BAPI_PRODORD_CREATE` | `ORDERDATA` → `ORDER_NUMBER`: routing and BOM exploded, operations scheduled, reservations, confirmation numbers, status `CRTD` | ✔ |
| `BAPI_PRODORD_CHANGE` | `ORDERDATA` + `ORDERDATAX` flags: dates, quantity (operations and components follow), scrap, priority, MRP controller, scheduler, storage location | ✔ |
| `BAPI_PRODORD_RELEASE`, `BAPI_PRODORD_COMPLETE_TECH`, `BAPI_PRODORD_SET_DELETION_FLAG` | `ORDERS` → `DETAIL_RETURN` per order: `REL`, `TECO`, `DLFL` | ✔ |
| `BAPI_PRODORDCONF_CREATE_TT` | `TIMETICKETS` (order + operation or confirmation number; yield, scrap, rework, activities, `FIN_CONF`), `GOODSMOVEMENTS` + `LINK_CONF_GOODSMOV`, `TESTRUN`, `POST_WRONG_ENTRIES` (`1` = failed movements to postprocessing, table `AFFW`) → `DETAIL_RETURN` with `CONF_NO` / `CONF_CNT`. **Backflushes** the components allocated to the operation | ✔ |
| `BAPI_PRODORDCONF_CANCEL` | reverse a confirmation and its goods movements | ✔ |
| `BAPI_GOODSMVT_CREATE` | `GOODSMVT_CODE` `02` (101/102 for order, `MVT_IND F`), `03` (201 cost center, 261/262 order, 551 scrap), `04` (311/312 transfer), `05` (501, 561 initial entry); stock checked (`M7 021`), order quantities and statuses updated → `MATERIALDOCUMENT` | ✔ |
| `BAPI_GOODSMVT_CANCEL`, `BAPI_GOODSMVT_GETDETAIL` | reverse / read a material document | ✔ / |
| `BAPI_SALESORDER_GETLIST` | a customer's sales order items with delivered quantity and status | |
| `BAPI_TRANSACTION_COMMIT` (`WAIT`), `BAPI_TRANSACTION_ROLLBACK` | end the LUW | |

Behaviour worth knowing, as on ECC:

- Material numbers are 18 characters with leading zeros (`000000000000100001`). The material BAPIs
  convert `100001`; `CS_BOM_EXPL_MAT_V2` and `RFC_READ_TABLE` do not. Order numbers are 12 digits
  (`000001000003`) and the order BAPIs take them as given: `1000003` does not exist.
- `BAPI_PRODORD_GET_DETAIL` returns nothing but RETURN unless `ORDER_OBJECTS` flags the tables.
- Confirming an order that is not released fails with `BS 013 System status CRTD is active`;
  deletion-flagged and closed orders refuse confirmations and goods movements.
- Order status follows the data: `PCNF` / `CNF` from operation confirmations, `PDLV` / `DLV` from
  goods receipts (`ELIKZ` when the quantity is reached or `NO_MORE_GR = 'X'`), `GMPS` after any
  goods movement; `AFKO-IGMNG` is the yield confirmed at the last operation.
- Display users (`RFC_READ`, `role: display`) can read everything; write BAPIs answer with an
  authorization error in RETURN.

## Objects and tables

The seeded plant 1000 (dates relative to the day of seeding):

- **Materials** (`MARA`, `MAKT`, `MARC`, `MBEW`): front and rear caliper assemblies (`FERT` 100001,
  100002), machined housing, plated piston, machined bracket (`HALB` 200001–200003), castings, blanks,
  forgings, seals, bleeders, guide pins, pad sets, cartons (`ROH` / `VERP` 300001–300009).
- **BOMs** (`MAST`, `STKO`, `STPO`): two levels; raw materials backflushed (`RGEKZ`).
- **Routings** (`MAPL`, `PLKO`, `PLPO`) on **work centres** (`CRHD`, `CRTX`) MACH-01, MACH-02,
  PLAT-01, ASSY-01, TEST-01, PACK-01.
- **Production orders** (`AUFK`, `AFKO`, `AFPO`, `AFVC`, `AFVV`, `RESB`, status `JEST` / `TJ02T`):
  eleven, in every state: created, released, partly confirmed, confirmed and delivered, TECO,
  short-closed, deletion-flagged, one for a sales order.
- **Confirmations** (`AFRU`), **failed movements** (`AFFW`), **material documents** (`MKPF`, `MSEG`)
  from the history: opening stock (561), issues (261), backflushes, receipts (101), deliveries (601).
- **Stock** (`MARD`) in storage locations 0001 raw, 0002 production supply, 0003 finished goods,
  0004 shipping (`T001L`).
- **Sales** (`KNA1`, `VBAK`, `VBAP`, `VBUK`): three customers, six orders, open to completed.
- **Configuration**: `T001W`, `T003O` (PP01, PP02), `T156T` movement types, `NRIV` number ranges.

Field names, keys and types are ECC's as an integrator sees them through RFC; each table carries the
subset an MES integration touches. Everything was written from general ECC knowledge; no SAP
documentation is copied into this repository.

## The Live View (object browser)

The application server and its database, with counters (calls, errors, commits, rollbacks, locks,
uncommitted rows). Tabs: **Overview** (open RFC connections and their LUWs, enqueue locks like SM12,
locked users, the activity feed with every call, commit, rollback and lost LUW), **Production
orders** (operations, components, confirmations, goods movements; hold the order lock as a SAP GUI
user), **Materials, BOMs, routings**, **Stock**, **Material documents**, **Sales orders**, **Tables**
(any table with an Open SQL WHERE), and a **BAPI console** that runs any function module with an
optional commit. **Reset data** reseeds plant 1000.

## Presets, faults, settings

| Preset | |
|---|---|
| `ecc-plant-1000` | production system EC1, client 100 |
| `ecc-qas-unreliable` | quality system EQ1, client 200: 5% of commits terminate in the update task, sessions time out after 2 minutes, users lock after 3 failed logons |

Device faults map to what an RFC caller sees: **power off** closes the port; **not running**
(application server stopped) and **protocol error** answer `RFC_COMMUNICATION_FAILURE`; **latency**
slows every call; **comm loss** and **flap** drop connections. Scenarios: *application server down
for 2 minutes*, *slow dialog response*. Protocol settings: SID, client, system number, port, users
(`[{ user, password, role: full | display }]`, edit as JSON), session idle timeout, failed-logon
limit, update failure rate.

KPI tags (for the generic tag tools and Fuuz dashboards): `OrdersCreated`, `OrdersReleased`,
`OrdersTeco`, `LastOrderNumber`, `LastMaterialDocument`, `FinishedGoodsStock`, `OpenConnections`,
`OpenLuwRows`, `EnqueueLocks`, `RfcCalls`, `RfcErrors`, `Commits`, `Rollbacks`.

## Using it from Fuuz

[fuuz/](fuuz/README.md) is the Fuuz package: a **SAP RFC** device (`simsSapEcc`, driver `sapRfc`) and six System
flows (order list and detail, stock, generic call, operation confirmation, goods receipt) that send real BAPI calls
through the gateway. It targets the real `sapRfc` driver, so it is **not runnable until that driver loads and the
simulator speaks RFC** (needs the SAP NW RFC SDK and a rebuilt driver; see fuuz/README.md). Its flow logic is tested
against this simulator's engine in `test/fuuz.test.mjs`.

The JSON endpoint above stays for testing and for the Live View's console; the payloads are the same
`{ functionName, parameters }` objects, so anything tried there carries over to the device.

## Tests

```powershell
cd sims; npm test -w @plant-sim/sap-ecc
```

`test/fuuz.test.mjs` runs the Fuuz package's flow transforms against the engine (connection kept, and per call as
sapRfc 2026.9.1 does it); `test/rfc.test.mjs` covers logon, errors, parameter checks, `RFC_READ_TABLE`, material, BOM, order
and sales reads; `test/luw.test.mjs` covers commit and rollback across calls, batches and sessions,
number range gaps, enqueue locks, the create → release → confirm (backflush) → receive → TECO →
cancel cycle, goods movement checks, transfers and reversals, display users, update failures,
persistence across a restart and device faults.
