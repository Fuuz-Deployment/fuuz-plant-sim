---
title: Add a test case and deploy
minutes: 8
page: dataMappings
deepLink: /system/orchestration/dataMappings
routeConfirmed: false
screenshot: shots/06-data-mapping/04-test-case.png
shot:
  show: The Test Cases tab of bootcampPostingToProductionRecord with asmZeroOneSample passing (green), and the Deploy button.
  highlight: The passing test case and the Deploy button.
check: mapping.deployed
---
A test case pins down what the mapping must do. When someone changes the mapping later, the test case tells them if
they broke it.

## Steps

1. In the mapping, open **Test Cases** and add one with the name in **Name it exactly**.
2. Input:

   ```
   { "topic": "acme/detroit/assembly/line1/asm-01/PostProduction",
     "message": { "type": "PostProduction", "posting": "ASM01_Label", "seq": 12, "timestamp": "2026-12-03T14:05:00.000Z",
       "context": { "Quantity": 50, "Cases": 5, "PartNumber": "BRK-4410-A", "WorkOrder": "WO-260412", "Station": "ASM-01", "TotalCount": 600 } } }
   ```

3. Expected output:

   ```
   { "site": "DETROIT", "workOrder": "WO-260412", "partNumber": "BRK-4410-A", "quantity": 50, "station": "ASM-01",
     "postedAt": "2026-12-03T14:05:00.000Z", "posting": "ASM01_Label #12" }
   ```

4. Run the test case. It passes.
5. Click **Deploy**.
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
