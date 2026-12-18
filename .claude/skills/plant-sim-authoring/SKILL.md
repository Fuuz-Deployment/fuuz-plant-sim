---
name: plant-sim-authoring
description: Build or change a plant type for the plant-sim engine from a plain description ("a dairy with two HTST cells and a chiller that trips"), then run it and prove its failure modes with the plant-sim CLI. Use for new plant types, new archetypes, resizing a plant, or demo scenarios on the running sim.
---

# Authoring a plant type

The CLI is `node cli/bin/plant-sim.mjs` (call it `plant-sim` below). Always pass `--json` and
read `ok`, `data`, `error.code` and the exit code (0 ok, 1 invalid, 2 usage, 3 sim unreachable,
4 sim error, 5 file error). Details: `cli/README.md`. Field meanings: `contracts/profile.md`.

## Workflow
1. **Learn the vocabulary**: `plant-sim ref --json`. It lists levels, behaviours and their fields,
   process types, expression roots and functions, and every enum, all read from the schemas.
2. **Reuse archetypes**: `plant-sim archetypes --json` (filter with `--kind`, `--industry`), then
   `plant-sim archetype <id> --json` for params, signals and failure modes. Write a new archetype only
   when nothing fits, and start from the closest one: `plant-sim new archetype <id> --from <closest>`.
3. **Start the plant**: `plant-sim new plant <id> --name "..."`. That gives a valid utilities
   starter (compressor and chiller). Use `--from <shipped plant>` to start from a similar plant instead.
4. **Edit** `profiles/<id>/profile.json` (or `plant-sim profile <id> --json`, change it, and
   `plant-sim save plant <file> --json`). Build the tree as Area → ProductionLine/ProcessCell →
   (WorkCell) → WorkUnit machine → EquipmentModule modules. Set the `process` to match how the
   machine makes product:
   - `continuousStrip`: coil lines
   - `cyclic`: presses, moulding, CNC
   - `batch`: phases with setpoints
   - `continuousFlow`: utilities and fillers

   Couple machines with `line.sequence`/`line.buffers`. Wire utilities to their consumers with
   `peer.<KEY>.<Signal>` (write `-` in the key as `_`). Give each size an `include`, and keep S small
   because it is the first gateway test.
5. **Loop until clean**: run `plant-sim validate --profile <id> --json` and fix every
   `data.errors[]`, which give `where` and `message`. Then run
   `plant-sim lint --profile <id> --json` and act on the warnings, or say why one does not apply.
6. **Check the shape**: `plant-sim preview <id> --size S --json`, then the same for M. Check the
   machine count, the failure modes per machine and the tag counts.
7. **Run it** (needs a sim on :4851, or `--api`):
   1. `plant-sim start <id> --size S --time-factor 60 --json`
   2. `plant-sim status --json`
   3. For each failure mode you care about: `plant-sim inject <machine> <mode> --start-p 0.8 --json`,
      then `plant-sim machine <machine> --json`. Confirm the effect signals move and the state changes.
   4. For a data-quality demo: `plant-sim sensor-fault --machine <m> --fault COMMS --hold-sec 3600`.
      The hold is in sim seconds, so scale it with the time factor.
8. **Report** what you built, the validate/lint result, and what you checked live. A plant that
   was only validated has not been shown to behave.

## Rules
- Contracts are law (README.md § Build rules). If the schema cannot express what the plant needs,
  stop and propose the contract change; do not work around it.
- Expressions use only `contracts/lib/expr.mjs`: no JS, no `eval`. `rand()` and `gauss()` are seeded,
  so the same seed gives the same plant.
- Effects on `follow`/`thermal` signals use `applyTo: "target"`, so they rise with the signal's
  own lag. Write effects as `running * m` when they should only show while the machine runs.
- Every machine should have at least one failure mode, or the analytics have nothing to find.
- MES Equipment codes come from `hierarchy/bindings/<id>.json` against the mesIsa95 snapshot. A new
  plant is UNBOUND until someone writes that binding. Never write to a Fuuz tenant from this
  workflow.
