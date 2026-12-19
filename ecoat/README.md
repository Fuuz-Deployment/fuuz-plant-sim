# E-coat line module for the plant sim

An OPC UA server for the e-coat line, in the plant sim's own convention: node ids `ns=1;s=ENT-ACME/SITE-DETROIT/AREA-COATING/MOCK-LN-ECOAT/<unit>/<module>/<Signal>`, with the MES equipment codes in the path, so the platform reads it exactly like the coil line (device subscriptions of type `nodeValues` through the plant-sim gateway).

**What it simulates (133 tags, 18 pieces of equipment):** the same hoist plan the Process Configuration screen shows (the MES app's `processConfiguration/src/plan.ts`) is the choreography. Fourteen carriers released ten minutes apart, repeated. So tank occupancy, carrier ids, dwell seconds and the two hoists' position, motion state and load come from the schedule; on top of that: bath temperature, level, pH and conductivity per tank, phosphate acid points, cleaner alkalinity, e-coat rectifier voltage and current (current decays as the film builds, and follows the number of frames on the rack), film build in microns, solids and anode-cell flow, oven zone setpoint and actual temperature with the dip when a carrier enters, burner and fan state, conveyor speed, carriers in line and completed.

**Control nodes** under `.../Sim`: `SimSpeed` (writable, 1 = real time, 120 = two simulated minutes per second), `ScenarioFilmLow` (writable: low solids and low film, the "paint drum B" story), `SimClock`.

```
# needs the MES app's planner source (csFuuz/fuuz-isa95-mes). Clone it next to this repo or set PROCESS_CONFIG_SRC.
npm install && npm run build      # bundles plan.ts and model.ts from PROCESS_CONFIG_SRC into lib/
node ecoat-sim.mjs --speed 60     # --port 4870 --path /UA/PlantSim --spec (writes tags.json)
node client-check.mjs opc.tcp://localhost:4870/UA/PlantSim 25     # connects as the gateway would and checks the values
```
`client-check.mjs` passes on this machine: 133 tags read Good, hoist positions change, rectifier current follows the carrier and is zero when the tank is empty, e-coat pH and conductivity stay in range, a subscription delivers changes, `SimSpeed` is writable.

The released e-coat line simulator is its own repo now (`Fuuz-Deployment/factory-sim-e-coat-line`) and runs in the
fuuz-sim app; this folder is the module it started from.

## Putting it on the plant sim
1. Run it on this computer as above (`npm start` is `node ecoat-sim.mjs`; it listens on 4870). The Fuuz gateway, in
   Docker, reaches it at `opc.tcp://host.docker.internal:4870/UA/PlantSim`.
2. `TENANT_HELPER=<path to the MES app's seed/tenant.cjs> node wire-tenant.cjs` is a dry run; adding `--apply` with `ECOAT_ALLOW_TENANT_WRITES=1` creates the device `ecoatSimOpcua`, the gateway link `plant-sim-gateway.ecoatSimOpcua` and 130 subscriptions `ps.<unit>.<module>.<signal>` in the tenant. Dry run by default.
3. Edge mapping rules (state to equipment state history, and so on) come after that, through the Edge Mapping screens.

## What this is not
It is a sidecar, not a plant type of the sim's own engine: it does not have that engine's failure modes and P-F curves or its console tab. A plant type for e-coat would be the fuller route (profile, bindings validated against the equipment snapshot) and can reuse this tag list. The carriers here are choreography from the plan, not from a PLC.
