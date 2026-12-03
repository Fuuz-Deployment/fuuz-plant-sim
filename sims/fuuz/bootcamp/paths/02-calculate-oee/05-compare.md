---
title: Compare with the MES
minutes: 3
check: oee.matches
---
A calculation you cannot check is a guess. The MES calculates OEE from the same three factors, so your result
should agree with it to within rounding.

## Steps

1. Look at your last result: `data.oee x 100` against `data.mesOee`.
2. Click **Check my work**. It compares your newest result that has both numbers.

## You should see

**Passed**: "Yours 79.0 %, the MES 79.0 %." The check allows 2 points of difference, because the MES rounds each
factor to one decimal.

## If it does not work

- **close, but more than 2 points apart**: the factors and the OEE were read at different moments. Read all four
  nodes in one call, as the expression in step 3 does.
- **Yours 0.8 %**: you divided by 100 twice. **Yours 7900 %**: you did not divide at all.
