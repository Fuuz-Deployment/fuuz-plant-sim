# sap-odata-mock: SAP Gateway OData service on SAP's open-source mock server

An **OData V2 service the way an ECC 6.0 with SAP Gateway serves it**, for the SAP OData path in Fuuz.
The OData engine is SAP's own open-source mock server, [`@sap-ux/fe-mockserver-core`](https://github.com/SAP/open-ux-odata)
(Apache-2.0, the engine behind SAP Fiori tools). This app adds the SAP Gateway front door around it, plus
plant 1000 data taken from the [sap-ecc](../sap-ecc/README.md) simulator's seed.

| | |
|---|---|
| Where it runs | On your computer, in the fuuz-sim app (`PORT=8122`); the Fuuz gateway (in Docker) reaches it at `host.docker.internal:8122` |
| Service | `http://localhost:8122/sap/opu/odata/sap/ZPP_PRODORD_SRV/` (from the gateway `http://host.docker.internal:8122/…`) |
| Metadata | `…/ZPP_PRODORD_SRV/$metadata` |
| System | SID `EC1`, client `100` (`?sap-client=100` optional) |
| Users | `RFC_FUUZ` (read and change), `RFC_READ` (read only), password `Fuuz-Sim-1` (`ODATA_PASSWORD` overrides) |

Install: the fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator;
pick SAP Gateway OData (production orders) in the setup wizard and turn it on in the dashboard.

Run from source (Node.js 22.18 or later, which runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` type-checks it):

```
npm ci
PORT=8122 npm start            # http://localhost:8122/sap/opu/odata/sap/ZPP_PRODORD_SRV/$metadata, /health
npm test
```

Without `PORT` it listens on 8000. Other variables: `HOST` (0.0.0.0), `SAP_CLIENT` (100), `SAP_SID` (EC1),
`ODATA_USERS` (`USER:password:full|read,…`), `ODATA_PASSWORD`, `LOG_REQUESTS=1`.

## The service: ZPP_PRODORD_SRV

A customer SEGW service of the kind an ECC plant builds for its MES. The definition is **our own**
([service/metadata.xml](service/metadata.xml)); nothing is copied from an SAP-delivered service.

| Entity set | Key | Content |
|---|---|---|
| `ProductionOrderSet` | `OrderNumber` | order type, plant, material and text, target / confirmed / scrap / delivered quantity, basic dates, system status; navigation `Operations` |
| `OperationSet` | `OrderNumber`, `OperationNumber` | work center, text, control key, quantity, confirmed yield and scrap, scheduled dates; navigation `Order` |
| `MaterialSet` | `Material` | description, type, group, base unit |
| `StockSet` | `Material`, `Plant`, `StorageLocation` | unrestricted, quality inspection, blocked (read only) |
| `ConfirmationSet` | `ConfirmationId` | create operation confirmations (order, operation, yield, scrap, final, text) |

The data is made by `tools/make-mockdata.mjs` (`npm run data`) and committed in `data/`. It seeds a throwaway ECC database and
reads it through the BAPIs and tables, so orders, operations, materials and stock match the sap-ecc simulator
**as seeded**. Dates are relative to the day it was made, which it records in `service/mockdata.json` (`madeOn`,
outside `data/` so the mock server never reads it as an entity set). On start the server ages the data to today:
it gives the mock server a temporary copy of `data/` with every `/Date(ms)/` moved by the whole days (UTC) since
`madeOn` (`src/aging.ts`; removed again on stop), so the orders are due this week however old the commit is. `/`
shows `dataMadeOn` and `agedDays`.

## What a client meets, as on a real SAP Gateway

- **Basic auth**: 401 with `WWW-Authenticate: Basic realm="SAP NetWeaver Application Server [EC1/100]"`.
- **`sap-client`**: any client other than 100 is a logon failure.
- **CSRF**: send `x-csrf-token: Fetch` on a GET (the service root is the usual one) and the token comes back in
  the same header, with a session cookie. Every POST, PUT, PATCH, MERGE or DELETE needs that token; without it,
  `403` with `x-csrf-token: Required` and `CSRF token validation failed`. A token belongs to the user who fetched it.
- **Authorization**: `RFC_READ` gets `403` with an SAP error body on any change.
- **OData V2 JSON**: the `d` / `d.results` envelope, `__metadata`, `__count`, dates as `/Date(ms)/`, decimals as
  strings. Query options: `$filter`, `$select`, `$expand`, `$orderby`, `$top`, `$skip`, `$inlinecount`,
  `$count`, `$format=json`.
- **`$batch`** (multipart/mixed), answered `202 Accepted`.
- **Errors** in SAP's shape: `{ error: { code, message: { lang, value }, innererror: { … errordetails } } }`, for
  example `/IWFND/MED/170` for an unknown service.

## Not like a real system

- **No business logic.** A confirmation is stored, but it does not change the operation's confirmed yield or
  the order's status. The sap-ecc simulator is where BAPIs, LUWs and locks behave like ECC. This app is about the
  OData protocol.
- **Changes live in memory** and are gone when the simulator restarts.
- **ETags** come back as `@odata.etag` in each entry. SAP Gateway V2 puts them in `__metadata.etag`. This is the
  mock server's format.
- **One service.** The S/4HANA released APIs (`API_PRODUCTION_ORDER_2_SRV` and others) are not modeled; their
  definitions are SAP's.

## Settings (environment)

| Variable | Default | |
|---|---|---|
| `SAP_ODATA_PORT` | `8122` | host port |
| `SAP_ODATA_CLIENT` / `SAP_ODATA_SID` | `100` / `EC1` | client and system id |
| `SAP_ODATA_USERS` | `RFC_FUUZ:Fuuz-Sim-1:full,RFC_READ:Fuuz-Sim-1:read` | `USER:password:full\|read`, comma separated |
| `SAP_ODATA_PASSWORD` | | replaces every user's password |
| `SAP_ODATA_LOG_REQUESTS` | `0` | `1` logs each request |

## Tests

`npm test` (in this folder, after `npm ci`) checks logon, metadata, queries, CSRF, the read-only user and `$batch`
against the server in-process. The tests make the data first if `data/` is missing.

## Licenses

`@sap-ux/fe-mockserver-core` and its dependencies are Apache-2.0 (see [NOTICE](NOTICE)). The service definition and
data are this project's own.
