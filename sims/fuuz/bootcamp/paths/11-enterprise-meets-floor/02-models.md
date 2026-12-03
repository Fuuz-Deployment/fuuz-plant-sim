---
title: Have Claude create the data models
minutes: 10
page: dataModels
deepLink: /system/dataModeling/dataModels
routeConfirmed: true
check: floor.models
---
Two small models. `BootcampOrderTracker` holds one row per SAP order: what SAP asked for and what the floor made.
`BootcampProductionCount` logs every count that moved an order on, so you can see how the number came about.

The tracker has **data change capture** on: Fuuz records every change of a row, and an Integration flow can start
from those changes (step 6).

## Steps

1. Ask Claude:

   ```
   In my Fuuz tenant, create two data models in the module Bootcamp 301 (id bootcamp301). Show me your plan and the model definitions first and wait for my OK.

   1. BootcampOrderTracker, transactional. One row per SAP production order. Fields:
      id (ID!, unique, the SAP order number), material (String), plant (String), unit (String),
      targetQty (Float), producedQty (Float), status (String: open, running, complete, confirmed or confirmFailed),
      startCounter (Float, the filler counter when the order started counting),
      lastCounter (Float, the filler counter at the last count), sapFinish (String, the due date from SAP),
      confirmation (String, SAP's confirmation number), confirmError (String), confirmedAt (DateTime).
      Label field: id. Index on status. Turn data change capture on, so a flow can be triggered by changes to its rows.

   2. BootcampProductionCount, transactional. One row per count that moved an order on. Fields:
      id (ID!, unique), orderId (String!), delta (Float!), counter (Float), source (String), countedAt (DateTime!).
      Label field: id. Index on orderId.

   Validate, create and deploy both, then list their fields back to me.
   ```

2. Read the plan. Check the field names and types against the prompt, then allow it.
3. Click **Open Data Models**. Search for `Bootcamp`: both models are there, in module Bootcamp 301, with a
   deployment.
4. Click **Check my work**.

## What Claude should build

- Two data models with the fields above, in module `bootcamp301`, each with a deployed version.
- On `BootcampOrderTracker`, data change capture exposed in the model definition (`metadata.mfgx.dataChangeCapture`).

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data model | Name | `BootcampOrderTracker` |
| Data model | Name | `BootcampProductionCount` |
| Data model | Module | `Bootcamp 301` |

## You should see

**Passed**: "BootcampOrderTracker and BootcampProductionCount are deployed in Bootcamp 301."

## If it does not work

- **"one or more fields that have a reserved name"**: a field is called `createdAt`, `updatedAt`, `dataChanges` or
  similar. Those exist on every model already. Ask Claude to rename it.
- **The model definition is refused because of `unique`**: on a field, `unique` belongs under the field's
  `metadata` (`{ "name": "id", "type": "ID!", "metadata": { "unique": true } }`). Ask Claude to move it there.
- **Created but not deployed**: ask Claude to deploy the latest version of each model. Model deploys run in the
  background: Claude has to wait until the deployment's status is `deployed`.
