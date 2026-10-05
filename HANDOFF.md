# plant-sim: handoff note (2026-10-05)

Written for: whichever session picks this up (Agent C's session, if credit runs out). Branch
`worktree-plant-sim`, worktree `.claude/worktrees/plant-sim`. Read README.md (the build rules),
PLAN.md and contracts/ first.

## Done and committed
| Commit | What |
|---|---|
| c2baa29fb | wave 0: plan, contracts, the mesIsa95 hierarchy snapshot, compose skeleton |
| 9dda49643 | wave 1: sim engine, collector, netctl, console shell, five plant types; contracts v1.1 |
| ff605b4d0 | wave 2 part 1: steel processing (RF01/RF02/CTL01/SL01 existing, BL01 proposed), all console tabs, engine v1.2 (slit runs, planned repair, pitchM, reasonRoles) |
| ed6825933 | compose builds from committed code; docker/HOST-RUNBOOK.md (PC + Tailscale + gateway pairing) |

Last full test pass:
- sim 85/85, collector 30/30 (46/46 with QuestDB), netctl 9/9, steel profile 8/8;
- console: build, smoke, nginx rule, render;
- contracts and validator clean.

## In progress
- **analytics/ (agent F, uncommitted).** The detectors, the 4 push streams and scoring work. Best
  scores so far:
  - plastics: 95% caught ≥24 h ahead, 0 false alerts/asset-week;
  - steel: 87.5%, 0 false, 3 of 4 planned repairs caught first;
  - metal-fab: 87%, but 0.38 false/asset-week after the last tuning step (0.03 one step earlier).

  F was resumed to fix that regression, re-score steel on its v1.2 profile, add `lastCatchUp` and
  `/signals {open, pending}` (contracts/harness-api.md), and get `npm test` green. **When it lands:**
  commit analytics/ (its `.gitignore` keeps `.cache/`, about 600 MB, out of git), then remove
  `profiles: ["analytics"]` from the harness service in docker/docker-compose.yml.

## Current direction: GATEWAY-DEMO.md (2026-10-05, overrides wave 3 G as written)
Plan: [GATEWAY-DEMO.md](GATEWAY-DEMO.md). The pipeline is one-command connect → edgeTelemetry cloud
historian → hierarchy sync → bindings into the coil/MES flows → the Edge Data Explorer screen. **It
replaces creating DeviceSubscriptions by hand in the Fuuz UI.**
- Phase 0 probe list (8 writes + pairing) for Craig: [edge/PHASE0-PROBES.md](edge/PHASE0-PROBES.md).
  **Waiting for his approval.** mesIsa95 has no paired gateway yet; that comes first.
- Then phases 1–6 of the plan, one at a time. Each phase's tenant writes are listed once and approved once.
- **Analytics is done and committed.** Final scores (14-day backfills at M):

  | Plant | Caught ≥24 h ahead | False alerts / asset-week |
  |---|---|---|
  | metal-fab | 87% | 0.03 |
  | plastics | 95.2% | 0 |
  | steel | 93.8% | 0 (3 of 4 planned repairs caught first) |

  `npm test` 26/26. The harness is a default compose service, with /ingest (including QuestDB memory)
  and /offline-budget for the dashboard's QuestDB panel. **Parked proposals:** a re-learned baseline
  store after repairs (2 misses come from a commissioning baseline contaminated by an earlier
  episode), and a scoring rule for overlapping episodes. The Phase F fact cursor must key on
  (WorkUnit, seq), not ts.

## Queued after the gateway and Edge Data Explorer work: Fuuz Edge Studio (2026-10-05)
Brief: /home/claude/briefs/edge-studio.md (Craig, via the coordinating session).
- **What:** a connectivity-first companion container **around** the closed Fuuz gateway binary. It
  keeps a local offline project (hierarchy, devices, mappings, pipelines, multi-point state rules,
  driver packages), diffs it against a tenant and deploys it in one reviewed step. It generates edge
  and cloud flows, and has an SDK for custom drivers (sidecar if not native).
- **Roles:** A (this session) leads architecture and gateway/tenant integration, C builds, D designs
  UX. Everything for C or D goes through the coordinating session.
- **Phase 1 is design only:** `external/edge-studio/ARCHITECTURE.md` (A), `UX.md` + mock-up (D),
  `PLAN.md` (A with C), then Craig reviews.
- **Carry in from this week:** `createDeviceSubscription` derives the topic while **upsert gives
  null and crashes the opcuaClient driver** (the brief's "API-created subscriptions get no topic" is
  the upsert case); the gateway builds `api.` + host (fuuz-proxy); the app host does not serve the
  Socket.IO bus; the gateway's subscription-service socket auth/timeout is unresolved; `periodic`
  is still unprobed.

## Craig's 2026-10-05 asks (contract v1.3, already written into contracts/)
- **Machinery on demand:** `POST /nodes/:code/enabled` (control-api.md). It is instant, keeps the
  OPC UA nodes, and is persisted per plant type. One active plant (reason in control-api.md); swap
  must take ≤ 2 s. → **agent A** (sim/).
- **Historian monitoring + offline model:** harness `GET /ingest`, `GET /offline-budget`, a local
  `facts` forwarding stream, and the link state from netctl (harness-api.md § v1.3) → **agent F**
  (queued after its finish list).
- **Console:** an "Edge store" tab (ingest monitoring); the Link tab gets the facts backlog and the
  budget calculator; enable/disable toggles on Plant, Floor and WorkUnit → **agent C**, after A and F.
- **Rebuild the PC stack after C lands** (sim, harness and ui all change). Compose already has the
  harness mounts and env.
- Order: F → A → C → G → H, one at a time.

## Next (one agent at a time; credit is low)
1. **Wave 3 G: edge and cloud flow authoring, no pushes.** The brief I used is reconstructible from
   PLAN §8/§9/§11/§12 and contracts/plc-interface.md (§ Changes needed in the coil module):
   - edge flows `psCollectRaw` and `psPush5m` (generated from analytics/sql + jsonata);
   - cloud flow `psPlcFactIngest` with the EdgeFactCursor;
   - edgeTelemetry model drafts;
   - the coil-module change spec;
   - edge/DEPLOY.md with an approval gate before every tenant write, and a dry-run-default deploy.mjs;
   - tools/reconcile.mjs.

   Key facts: questdb driver function ids are `timeseriesQuery`, `timeseriesWriteRaw`, etc.
   **Use writeRaw (ILP), not write** (contracts/questdb-notes.md). DeviceSubscriptions are created in
   the Fuuz UI. Edge flows must be bound to the gateway. Count facts that carry `slitRunCode` must
   **not** go to router 320.
2. **Wave 3 H: integration QA** on the PC stack, using what the host runbook reports back (the CHECKs).
3. **Phase F** on mesIsa95: **Craig approves each step.** The coil module lives on branch
   `worktree-account-a` (another session deploys screens there; message it before touching
   coilProcessing).

## Small known gaps (not blocking)
- Engine:
  - `uow.trimWidthMm`/`usedWidthMm` are not in the expression context (the SL01 trim signal is a 4%
    estimate);
  - `pitchM` cannot be an expression.
- The steel README lists the DowntimeReason codes Phase F must seed.
- netctl iptables has only been model-tested. The gateway config.json port field and the QuestDB
  healthcheck are first-boot CHECKs in HOST-RUNBOOK.md.
