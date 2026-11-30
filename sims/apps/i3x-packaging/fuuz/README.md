# i3X packaging line → Fuuz package (`simsI3x`)

```
i3X 1.0 server (http://172.30.0.71:8000/v1)
   POST /v1/objects/value { elementIds: [line, air header, 6 machines], maxDepth: 0 }
        ▲
        │  HTTP Client simsI3xLine3            simsI3xPoll (Edge flow, on the gateway)
        └──────────────────────────────────── schedule: every minute + delay chain = every 5 s
                                                       │
                        shape.jsonata: VQT reply → { values: { "filler.mainDrive.current": 32, … }, quality, timestamp }
                                                       │  POST /i3x/line3
                                                       ▼
            HTTP Server simsI3xIngestServer (gateway port 5743): subscription sims.simsI3xIngestServer.line3
```

The gateway has no i3X driver. i3X is a REST API, so an edge flow calls it through an HTTP Client device and posts a
flat snapshot (about 70 values: line state, rates, OEE factors and counts; the air header; each machine's PackML state,
speed, counts and main drive) into an HTTP Server subscription. That is how an edge flow's data reaches the tenant as
a device subscription (dashboards, Event Console). Same pattern as `apps/ai-datacenter/fuuz` and `apps/mtconnect-cnc/fuuz`.

| Record | Ids |
|---|---|
| Devices | `simsI3xLine3` (HTTPClient, `http://172.30.0.71:8000`; requests go to `/v1/…`, because the client resolves a leading-slash path against the host), `simsI3xIngestServer` (HTTPServer, port 5743), `simsI3xIngestClient` (HTTPClient, `http://127.0.0.1:5743`) |
| Subscription | `sims.simsI3xIngestServer.line3` (httpEndpoint `/i3x/line3`) |
| Flow | `simsI3xPoll` (Edge, module `simsI3x`), bound as `plant-sim-gateway.simsI3xPoll` |
| Dashboard | screen `plantSimI3XPackagingLineDashboard`, route `simsI3xDashboard`, in the shared Plant Simulators role |

The two HTTP Client devices show "404" as their gateway status: the status check requests the base URL itself, which
neither server answers. The flow's own requests go to real paths.

```
node build.mjs                      # dist/fuuz-i3x.json: devices, subscription, flow
node package.mjs [--emit <dir>]     # the Package Builder definition (+ GraphQL for the API Explorer)
node install.mjs --emit <dir>       # numbered GraphQL documents to create everything in a tenant
```
