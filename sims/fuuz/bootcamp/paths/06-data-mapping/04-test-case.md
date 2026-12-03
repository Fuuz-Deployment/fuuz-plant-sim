---
title: Add a test case and deploy
minutes: 8
page: dataMappings
deepLink: /system/orchestration/dataMappings
routeConfirmed: true
screenshot: shots/06-data-mapping/04-test-case.png
shot:
  show: The Data Mapper for bootcampPostingToProductionRecord with the test case asmZeroOneSample open (input payload and expected output), its Mapping Result in the console, and the Deploy button.
  highlight: The test case, its expected output, the Mapping Result output and the Deploy button.
check: mapping.deployed
---
A test case pins down what the mapping must do. When someone changes the mapping later, the test case tells them if
they broke it.

## Steps

1. In the mapping's **Test Cases** panel, click **+** (Add a new test case) and use the name in **Name it exactly**.
2. Input Payload:

   ```
   { "topic": "acme/detroit/assembly/line1/asm-01/PostProduction",
     "message": { "type": "PostProduction", "posting": "ASM01_Label", "seq": 12, "timestamp": "2026-12-03T14:05:00.000Z",
       "context": { "Quantity": 50, "Cases": 5, "PartNumber": "BRK-4410-A", "WorkOrder": "WO-260412", "Station": "ASM-01", "TotalCount": 600 } } }
   ```

3. Expected Output:

   ```
   { "site": "DETROIT", "workOrder": "WO-260412", "partNumber": "BRK-4410-A", "quantity": 50, "station": "ASM-01",
     "postedAt": "2026-12-03T14:05:00.000Z", "posting": "ASM01_Label" }
   ```

4. Save the test case, then run it (the play button of the Test Cases panel). The console shows the **Mapping
   Result**: its `output` is the expected output.
5. Click **Deploy** (the upload button at the right of the Data Mapper's toolbar).
6. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Data mapping test case | Name | `asmZeroOneSample` |

## You should see

**Passed**: "bootcampPostingToProductionRecord is deployed with 1 test case(s)."

## If it does not work

- The test fails on `quantity`: the expected output has `"50"` (text). Make it `50`.
- **deployed but has no test case**: save the test case before you deploy.
