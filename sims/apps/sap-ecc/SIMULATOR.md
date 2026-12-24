# sap-ecc: SAP ECC 6.0 simulator

The first business-system simulator in the set. Instead of generating signals it **keeps master and
transactional data** (an ECC-style database that survives restarts) and exposes it through the real
**BAPI and RFC function module interfaces**: the same names, IMPORT / EXPORT / TABLES parameters,
structures, RETURN messages, LUW commit / rollback, enqueue locks and number ranges an integration
meets on a production ECC 6.0 system.

| | |
|---|---|
| Where it runs | On your computer, in the fuuz-sim app; the Fuuz gateway (in Docker) reaches it at `host.docker.internal` |
| **Classic RFC** (gateway `sapgw00`) | TCP `3321` on the host (`RFC_PORT`; 3300 for sysnr `00` when unset), what node-rfc / open-rfc dial |
| **RFC over SOAP** (the HTTP path) | `http://localhost:8121/sap/bc/soap/rfc?sap-client=100` (`PROTOCOL_PORT`; from the gateway `http://host.docker.internal:8121`), as an ECC's ICF service |
| JSON test endpoint | `http://localhost:8121/rfc/v1` (node-rfc-shaped; used by the Live View console and tests) |
| Config UI, object browser | `http://localhost:7121` → **Live View** |
| System | SID `EC1`, client `100`, system number `00`, plant `1000` (Toledo brake plant) |
| RFC users | `RFC_FUUZ` (full) and `RFC_READ` (display only), password `Fuuz-Sim-1` (preset; `ECC_RFC_PASSWORD` overrides) |
| Database | SQLite, ECC table names, `ecc.sqlite` next to the saved config (`STATE_FILE`'s folder; `ECC_DB` overrides) |

Install: the fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator;
pick SAP ECC 6.0 in the setup wizard and turn it on in the dashboard. It starts with `install/sim.json`'s
environment (the ports above).

Run from source (Node.js 22.18 or later, which runs the TypeScript sources directly):

```
npm ci
PRESET=ecc-plant-1000 UI_PORT=7121 PROTOCOL_PORT=8121 RFC_PORT=3321 npm start
```

Without those variables it opens the UI on 8080, RFC over SOAP / JSON on 8000 and classic RFC on 3300.
Other variables: `ECC_DB`, `ECC_RESEED=1` (wipe and reseed on start), `ECC_AGE=0` (do not age the dates on start,
see below), `ECC_RFC_PASSWORD`,
`ADVERTISE_HOST` / `ADVERTISE_PORT` / `ADVERTISE_GATEWAY_PORT` (what the Device page shows clients).

## How Fuuz reaches it: RFC over SOAP now, classic RFC once the driver loads

**Now: RFC over SOAP.** Every ECC 6.0 has the ICF service `/sap/bc/soap/rfc` (activate it in SICF): any
RFC-enabled function module, BAPIs included, called with a SOAP envelope over HTTP(S), Basic auth and
`sap-client`. It needs no add-on or development on the SAP side, reaches exactly the BAPIs the RFC path
does, and Fuuz's **HTTP Client** driver can send it. The simulator answers it the same way, so the
HTTP variant of the Fuuz package ([fuuz/](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/sap-ecc/fuuz/README.md)) runs today and moves to a real ECC by
changing the device's URL and logon. (Other open interfaces were weighed: SOAP services in SOAMANAGER
and OData through SAP Gateway need customer development or add-ons on ECC; S/4HANA's released OData
APIs would be a separate facade.)

**Next: the gateway's `sapRfc` driver over classic RFC.** The driver is a thin wrapper around SAP's
node-rfc: `call({ functionName, parameters, options })` opens a connection with the device
configuration (`user`, `passwd`, `ahost`, `sysnr`, `client`, `lang`), calls, closes; `status()` opens
and pings. The shipped driver cannot load: its bundle replaced node-rfc's native binding
(`../binding/sapnwrfc`) with a missing-module stub and the gateway has no SAP NW RFC SDK, so requiring it
throws `MODULE_NOT_FOUND`. It reaches no SAP system, real or simulated.

The simulator now speaks classic RFC itself (next section), tested with
[open-rfc](https://github.com/marianfoo/open-rfc), an open-source (Apache-2.0) pure-TypeScript RFC
client with a node-rfc compatible `Client`. The plan for the gateway team:

1. **Alias node-rfc to open-rfc in the `sapRfc` driver**, e.g. `"node-rfc": "npm:open-rfc@0.2.6"` in
   its package.json (or `require('open-rfc')` where it requires `node-rfc`). No native binding and no
   SAP SDK are needed; `new Client(params)`, `open()`, `call(fm, params)`, `close()`, `ping()` and
   `alive` behave as node-rfc's. Pin the exact version.
2. **Fix the host setting:** the device field is `ahost`; node-rfc and open-rfc expect `ashost`
   (a client without it has no address).
3. **Fix the call schema:** the tenant's `call` schema requires `remoteFunctionModuleName` while the
   driver reads `functionName`.
4. **Keep the connection across calls** (or add a batch call): a connection per `call()` means a
   confirmation or goods movement and its `BAPI_TRANSACTION_COMMIT` sent as two calls never share a
   LUW (see below). One `Client` per device, reopened when `alive` is false, is what node-rfc
   integrations do.

The SAP RFC variant of the Fuuz package is ready for that and can be pointed at `host.docker.internal`,
gateway port `3321`.

## Classic RFC (gateway port 33&lt;sysnr&gt;)

The application server's gateway port: a direct connection (`ashost` + `sysnr`, TCP `3300` for
instance `00`; `RFC_PORT` or the *Classic RFC gateway port* setting moves it). Every call goes to the
same engine as SOAP and JSON, so RETURN messages, number ranges and locks are the same.

```js
import { Client } from 'open-rfc';          // node-rfc's Client API
const c = new Client({ ashost: 'localhost', gwserv: '3321', client: '100', user: 'RFC_FUUZ', passwd: 'Fuuz-Sim-1', lang: 'EN' });
await c.open();
const conf = await c.call('BAPI_PRODORDCONF_CREATE_TT', { TIMETICKETS: [{ ORDERID: '000001000003', OPERATION: '0010', YIELD: '5' }] });
await c.call('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' });  // same connection, same LUW
await c.close();
```

The fuuz-sim app runs it on `3321`, so give `gwserv: '3321'` (a port number or `sapgwNN`) instead of
relying on `sysnr`; from the Fuuz gateway use `ashost: 'host.docker.internal'`.

- **One connection is one SAP session.** Its LUW lives across calls until `BAPI_TRANSACTION_COMMIT`
  / `_ROLLBACK`; closing the connection (or the idle timeout) rolls back what is open and releases its
  enqueue locks. The Live View lists each RFC connection with its remote address, calls, uncommitted
  rows and locks.
- **Logon:** password logon for the configured users (`RFC_FUUZ`, `RFC_READ`), the configured client
  (`100`) and language `EN`. Wrong password, unknown client and locked user fail as
  `RFC_LOGON_FAILURE` with the system's message; failed logons count toward the user lock as they do
  over HTTP.
- **Metadata:** `RFC_GET_FUNCTION_INTERFACE` and `DDIF_FIELDINFO_GET` describe every function module
  and structure from the simulator's dictionary. `RFC_METADATA_GET` answers `FU_NOT_FOUND`, as on an
  ECC without it, and clients fall back to the two classic lookups.
- **Errors:** classic exceptions (`TABLE_NOT_AVAILABLE`, `FU_NOT_FOUND` from the interface lookup …)
  come back as `ABAPError` with the exception key and the connection stays open. A runtime error
  (unknown parameter, a value the ABAP side cannot take) ends the conversation, as a short dump does.
  An **ABAP message** (`MESSAGE` type E, A or X without `RAISING`) comes back as `ABAPError` with
  `RFC_ABAP_MESSAGE` and the message class, type, number and variables. The SAP session ends: the open
  LUW is rolled back, its locks are released and the conversation is closed. open-rfc, like node-rfc,
  logs on again for the next call. The *ABAP message error rate* setting makes posting BAPIs end this
  way (message class `ZSIM` 001, the type from *ABAP message type*). Over JSON the error has
  `codeString: "RFC_ABAP_MESSAGE"`, a session handle is closed (`sessionClosed: true`, then 410) and a
  batch stops there whatever `stopOnError` says. Over SOAP it is a `Client` fault and the `sap-contextid`
  context is dropped.
  A connection that has not logged on after 30 seconds is closed.
  A stopped application server refuses the connection; power off, comm loss and flap drop it.
- **Messages over 28 000 bytes** are fragmented in both directions; open-rfc only sends requests that
  large with `cpic_streaming: 'enabled'` in its connection parameters.
- **Not supported** (each is refused or simply not answered, as a system without it would be):
  SAProuter strings, SNC, logon tickets (`RFC_LOGON_FAILURE`), load balancing through a message server,
  registered (outbound) servers, callbacks, basXML / xRFC (STRING, XSTRING, deep tables), tRFC / qRFC
  and bgRFC. The simulator's function modules use none of them.

The protocol layer (`src/rfc/`) is an independent server-side implementation of what open-rfc's
open-source client code and tests show (see [NOTICE](NOTICE)); no SAP SDK files, SAP documentation or
captured SAP traffic were used.

## RFC over SOAP

```
POST /sap/bc/soap/rfc?sap-client=100        Authorization: Basic …        Content-Type: text/xml
<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/"><soap-env:Body>
  <urn:BAPI_PRODORD_GET_DETAIL xmlns:urn="urn:sap-com:document:sap:rfc:functions">
    <NUMBER>000001000003</NUMBER>
    <ORDER_OBJECTS><HEADER>X</HEADER><OPERATIONS>X</OPERATIONS></ORDER_OBJECTS>
    <OPERATION/>
  </urn:BAPI_PRODORD_GET_DETAIL>
</soap-env:Body></soap-env:Envelope>
```

- The reply is `<rfc:BAPI_PRODORD_GET_DETAIL.Response>` with every EXPORT, CHANGING and TABLES parameter:
  structures as child elements, table rows as `<item>`. Values: CHAR as text, NUMC with leading zeros,
  dates `YYYY-MM-DD` (`0000-00-00` initial; requests may also use `YYYYMMDD`), times `HH:MM:SS`, packed
  numbers as decimal text.
- ABAP exceptions and call errors are SOAP faults (HTTP 500): `faultstring` is the exception name
  (`TABLE_NOT_AVAILABLE`, `FU_NOT_FOUND`, `RFC_CONVERSION_FAILURE` …) and `detail` carries
  `<rfc:FM.Exception><Name/><Text/></…>`. Logon errors are HTTP 401 with a Basic challenge; a stopped
  application server is HTTP 503.
- **Sessions:** a call that leaves uncommitted work (a confirmation or goods movement waiting for
  `BAPI_TRANSACTION_COMMIT`) keeps its SAP session and sets the `sap-contextid` cookie. Send the cookie
  with the next request and the commit runs in the same LUW. A client that drops it gets a fresh,
  empty session: the commit does nothing and the abandoned session keeps its locks until it times out.
  A call that leaves nothing open (a read, the commit or rollback itself) ends its session. `?sap-sessioncmd=logoff` ends one explicitly.
- `GET /sap/bc/soap/wsdl11?services=<FM>[,<FM>…]` returns a WSDL for SOAP tooling.

## JSON test endpoint

The same calls in node-rfc's JSON shape, for the Live View console, the tests and quick experiments.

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

Every BAPI writes into its session's **logical unit of work**. Two kinds, as on ECC:

- **The production order BAPIs commit themselves** (`BAPI_PRODORD_CREATE`, `_CHANGE`, `_RELEASE`,
  `_COMPLETE_TECH`, `_SET_DELETION_FLAG`): their work is posted when they return, together with
  anything else open in the session.
- **Everything else waits for `BAPI_TRANSACTION_COMMIT` in the same session** (confirmations,
  confirmation cancellations, goods movements and their reversals). `BAPI_TRANSACTION_ROLLBACK`, the
  session ending (closed connection, dropped cookie, idle timeout) or an update failure discards it.

Consequences an integration meets:

- One request (or one `sapRfc` call) per function module means a confirmation or goods movement
  returns its confirmation / document number and then **disappears**; the following commit runs in a
  new, empty session. Keep the session: the `sap-contextid` cookie over SOAP, `/batch` or a session on
  the JSON endpoint.
- Numbers are drawn when the BAPI runs (order `AUFTRAG`, material document `MATBELEG` per year,
  reservations, confirmations, routing numbers). A rolled-back LUW leaves a **gap**.
- `BAPI_TRANSACTION_COMMIT` with `WAIT = 'X'` reports an update termination in its RETURN; without
  `WAIT` the failure is silent and the data is gone (the *update failure rate* setting, preset
  `ecc-qas-unreliable` = 5%).
- A year without a `MATBELEG` interval gets one, like the year before it, with its first posting.
- Inside a LUW the caller sees its own changes; other sessions see only committed data.

**Enqueue locks**: an open confirmation locks its order (`ESORDER`) and a goods movement locks the
material's plant data (`EMMARCE`), and its order when it has one, until the LUW ends; the self-committing order BAPIs hold the order lock
only while they run. Another connection then gets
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
| `BAPI_PRODORD_CREATE` | `ORDERDATA` → `ORDER_NUMBER`: routing and BOM exploded, operations scheduled, reservations, confirmation numbers, status `CRTD`; commits itself | ✔ |
| `BAPI_PRODORD_CHANGE` | `ORDERDATA` + `ORDERDATAX` flags: dates, quantity (operations and components follow), scrap, priority, MRP controller, scheduler, storage location | ✔ |
| `BAPI_PRODORD_RELEASE`, `BAPI_PRODORD_COMPLETE_TECH`, `BAPI_PRODORD_SET_DELETION_FLAG` | `ORDERS` → `DETAIL_RETURN` per order: `REL`, `TECO`, `DLFL`; commit themselves | ✔ |
| `BAPI_PRODORDCONF_CREATE_TT` | `TIMETICKETS` (order + operation or confirmation number; yield, scrap, rework, activities, `FIN_CONF`), `GOODSMOVEMENTS` + `LINK_CONF_GOODSMOV`, `TESTRUN`, `POST_WRONG_ENTRIES` (`1` = failed movements to postprocessing, table `AFFW`) → `DETAIL_RETURN` with `CONF_NO` / `CONF_CNT`. **Backflushes** the components allocated to the operation | ✔ |
| `BAPI_PRODORDCONF_CANCEL` | reverse a confirmation and its goods movements | ✔ |
| `BAPI_GOODSMVT_CREATE` | `GOODSMVT_CODE` `02` (101/102 for order, `MVT_IND F`), `03` (201 cost center, 261/262 order, 551 scrap), `04` (311/312 transfer), `05` (501, 561 initial entry); stock checked (`M7 021`), order quantities and statuses updated → `MATERIALDOCUMENT` | ✔ |
| `BAPI_GOODSMVT_CANCEL`, `BAPI_GOODSMVT_GETDETAIL` | reverse / read a material document | ✔ / |
| `BAPI_SALESORDER_GETLIST` | a customer's sales order items with delivered quantity and status | |
| `BAPI_TRANSACTION_COMMIT` (`WAIT`), `BAPI_TRANSACTION_ROLLBACK` | end the LUW | |

Behavior worth knowing, as on ECC:

- Material numbers are 18 characters with leading zeros (`000000000000100001`). The material BAPIs
  convert `100001`; `CS_BOM_EXPL_MAT_V2` and `RFC_READ_TABLE` do not. Order numbers are 12 digits
  (`000001000003`) and the order BAPIs take them as given: `1000003` does not exist.
- `BAPI_PRODORD_GET_DETAIL` returns nothing but RETURN unless `ORDER_OBJECTS` flags the tables.
- Confirming an order that is not released fails with `BS 013 System status CRTD is active`;
  deletion-flagged and closed orders refuse confirmations and goods movements.
- Order status follows the data: `PCNF` / `CNF` from operation confirmations, `PDLV` / `DLV` from
  goods receipts (`ELIKZ` when the quantity is reached or `NO_MORE_GR = 'X'`), `GMPS` after any
  goods movement; `AFKO-IGMNG` is the yield confirmed at the last operation.
- Quantities are not checked against a tolerance: a 101 beyond the order quantity and a 262 beyond what was
  withdrawn post, as they do on a system whose customizing makes those messages warnings. A 102 beyond the
  quantity received is refused.
- Display users (`RFC_READ`, `role: display`) can read everything; write BAPIs answer with an
  authorization error in RETURN.

## Objects and tables

The seeded plant 1000 (dates relative to the day of seeding):

**Dates stay current.** The database lives on between starts, so on every start the simulator ages it
(`src/ecc/aging.ts`): every date field of every table (DDIC type `D`) moves forward by the whole days since
the data was last current (`SIM_META` `agedTo`; for an older database the day of `seededAt`), in one
transaction. While it runs, `agedTo` follows the calendar and no data moves, so a restart shifts by the days
the simulator was off: open orders stay due this week, and everything posted keeps its distance to today.
Initial (`00000000`) and open-ended (`9999…`) dates stay, and so do document years (`MJAHR`, a key).
`ECC_AGE=0` turns it off; `ECC_RESEED=1` or Reset in the UI starts from a fresh seed.

- **Materials** (`MARA`, `MAKT`, `MARC`, `MBEW`): front and rear caliper assemblies (`FERT` 100001,
  100002), machined housing, plated piston, machined bracket (`HALB` 200001–200003), castings, blanks,
  forgings, seals, bleeders, guide pins, pad sets, cartons (`ROH` / `VERP` 300001–300009).
- **BOMs** (`MAST`, `STKO`, `STPO`): two levels; raw materials backflushed (`RGEKZ`).
- **Routings** (`MAPL`, `PLKO`, `PLPO`) on **work centers** (`CRHD`, `CRTX`) MACH-01, MACH-02,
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
limit, update failure rate, ABAP message error rate and type.

KPI tags (for the generic tag tools and Fuuz dashboards): `OrdersCreated`, `OrdersReleased`,
`OrdersTeco`, `LastOrderNumber`, `LastMaterialDocument`, `FinishedGoodsStock`, `OpenConnections`,
`OpenLuwRows`, `EnqueueLocks`, `RfcCalls`, `RfcErrors`, `Commits`, `Rollbacks`.

## Using it from Fuuz

[fuuz/](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/sap-ecc/fuuz/README.md) is the Fuuz package, with the same six System flows (order list and detail, stock,
generic call, operation confirmation, goods receipt) in two variants:

- **HTTP (runs today):** device `simsSapEccSoap` (HTTP Client, `http://host.docker.internal:8121`) and flows
  `simsSapEccSoap*`, RFC over SOAP with the commit in the same SAP session.
- **SAP RFC (once the driver loads):** device `simsSapEcc` (driver `sapRfc`, `host.docker.internal`,
  gateway port `3321`) and flows `simsSapEcc*`, over the simulator's classic RFC port; see the driver plan above.

## Tests

```
npm test
```

`test/soap.test.mjs` covers RFC over SOAP (envelopes, value formats, faults, logon, WSDL, the LUW across
requests with and without the session cookie); `test/fuuz.test.mjs` runs both variants of the Fuuz
package's flows (the SOAP ones over HTTP against the running simulator, the SAP RFC ones with the device
call bound per connection and per call); `test/rfc.test.mjs` drives classic RFC over TCP with open-rfc's
node-rfc compatible `Client` (logon, `STFC_CONNECTION`, reads, a confirmation and commit on one
connection, rollback, a lock between two connections, ABAP exceptions, failed logons, messages over
28 000 bytes, a client per call); `test/json.test.mjs` covers the JSON endpoint: logon, errors,
parameter checks, `RFC_READ_TABLE`, material, BOM, order and sales reads; `test/luw.test.mjs` covers commit and rollback across calls, batches and sessions,
number range gaps, enqueue locks, the create → release → confirm (backflush) → receive → TECO →
cancel cycle, self-committing order BAPIs, goods movement checks, transfers and reversals, display users, update failures,
persistence across a restart and device faults.
