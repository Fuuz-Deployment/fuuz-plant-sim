# MTConnect → Fuuz package

Fuuz has no MTConnect driver. This folder connects the four MTConnect CNC simulators to Fuuz using the gateway's
standard HTTP drivers. **Install it after `docker compose up` for `mtconnect-cnc`.**

```
CNC agent (/current XML) ──GET──▶ HTTP Client device ─┐
                                                      │   simsMtconnectPoll  (Edge flow, on the gateway)
                       schedule: every minute + delay chain = every 5 s
                                                      ▼
                         XML → JSON → shape snapshot → POST /mtconnect/<machine>
                                                      │
                                                      ▼
            HTTP Server device on the gateway (port 5741): one httpEndpoint device subscription per CNC
                                                      │   (topic mfgx.tenant.<t>.deviceSubscription.server.HTTPServer…)
                                                      ▼
                     simsMtconnectListener (backend Integration flow): listens and logs each machine
                     — or any flow of yours: add a Device Subscription node on sims.simsMtcIngestServer.<machine>
```

## What it installs (all ids start with `simsMtc` / `simsMtconnect`)

| Record | Ids |
|---|---|
| HTTP Client devices, one per CNC agent | `simsMtcFanucLathe`, `simsMtcHaasVf2`, `simsMtcHaasSt20`, `simsMtcMoriNhx5000` |
| HTTP Server on the gateway (ingest, port 5741) | `simsMtcIngestServer` |
| HTTP Client that posts into it (`http://127.0.0.1:5741`) | `simsMtcIngestClient` |
| Device subscriptions (httpEndpoint `/mtconnect/<machine>`) | `sims.simsMtcIngestServer.<machine>` × 4 |
| Edge flow, bound to the gateway | `simsMtconnectPoll` |
| Backend flow (example consumer) | `simsMtconnectListener` |

Each snapshot holds `machine, device, uuid, availability, emergencyStop, execution, controllerMode, program,
partCount, conditions[]` (only conditions that aren't Normal), `values{}` (name → latest value) and `observations[]`
(every sample, event and condition with its component, dataItemId, timestamp and sequence). An agent that doesn't
answer is posted as `availability: "UNAVAILABLE"` plus an `error`. The shape lives in [shape.jsonata](shape.jsonata).

## Prerequisites

- The Fuuz device gateway runs in Docker on the `plant-floor` network, so it can reach `cnc-*:5000/8082`.
- The HTTPClient and HTTPServer drivers are on the gateway (standard drivers).
- Edit [machines.json](machines.json) if your tenant, gateway, module, poll rate or machines differ, then run `node build.mjs`.

## Install

Either with an API key:

```powershell
node build.mjs
node install.mjs                 # dry run: lists what it will create
$env:FUUZ_API_URL="https://<your-fuuz-host>"; $env:FUUZ_API_KEY="<key>"; node install.mjs --apply
```

(The key can also go in the repo's gitignored `docker/.env`. It is never printed.)

Or without a key, through the tenant's API Explorer (System → Business Intelligence → API Explorer):

```powershell
node install.mjs --emit ./out
```

This writes `1-records`, `2-flows`, `3-deploy` and `4-bind`, each as `.graphql` plus `.variables.json`. Run them in order.
After step 1, check that every subscription came back with a `fullyQualifiedTopicName`. Step 3 needs the version
ids that step 2 returns.

The gateway picks up the devices and the edge flow on its next sync, and data starts on the next minute.

## Verify

- The gateway log `logs/HTTPClient/simsMtcIngestClient` shows `request - response` lines every 5 s.
- The `simsMtconnectListener` deployment log shows lines like `cnc-haas-vf2: ACTIVE / AUTOMATIC / program O1001 / parts 42 / alarms 0`.
- Test by hand from inside the gateway container:
  `curl -XPOST localhost:5741/mtconnect/cnc-fanuc-lathe -H 'Content-Type: application/json' -d '{"machine":"cnc-fanuc-lathe","execution":"TEST"}'`

## Remove

```powershell
node install.mjs --teardown           # dry run
node install.mjs --teardown --apply
```

Teardown also removes records from earlier versions of this package: the `simsMtconnectSnapshots` topic and the
`simsMtconnectEdgePublish` and `simsMtconnectPublish` flows.

## Why the edge flow posts by itself

The natural split would be an edge poll flow that hands data to a backend flow (`executeFlow`) or a topic, with
the backend flow then publishing to the subscriptions. Both hand-offs need tenant permissions that a gateway's
service user doesn't have by default:

- `executeFlow` needs `orchestration:executeFlow` on the target flow (it returns 403).
- Topic publish and subscribe are refused with "User is not authorized".

Calling a device function needs neither permission, so the edge flow posts each snapshot to the gateway's own
HTTP Server, and the device subscriptions are where backend flows pick the data up. If you do grant the gateway
user `orchestration:executeFlow`, you can move the shaping to a backend flow without changing the subscriptions.
