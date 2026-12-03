---
title: See postings mapped
minutes: 6
check: mapping.mapped
---
## Steps

1. Wait for a cell to post. With **Every N** at 5 (step 2) that takes about a minute; at 50, a few minutes.
2. Click **What my flows recorded** below. A `mapped` row shows the production record.
3. Click **Check my work**.

## You should see

**Passed**: "Work order WO-260412, 50 x BRK-4410-A at ASM-01."

## If it does not work

- No `mapped` row: open the flow log of `bootcampPostingMapper`. If it runs but stops at `PostProduction?`, the
  topic is not where `Decode` looks. Compare with the message you captured in step 2.
- **lacks or has the wrong type**: the Data Mapping node's output is wrapped. Change `Evidence` to use the field that
  holds the record, for example `"data": output`.
