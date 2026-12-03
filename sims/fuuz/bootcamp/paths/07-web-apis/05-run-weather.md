---
title: Fetch the weather
minutes: 2
page: dataFlows
deepLink: /system/orchestration/dataFlows
routeConfirmed: false
check: webApi.weather
---
## Steps

1. Run `bootcampWeatherFetch` with `{}`.
2. Look at the **Shape** output: temperature in °C, relative humidity in percent, and the observation time (UTC).
3. Click **Check my work**.

## You should see

**Passed**: "Bardstown: 4.2 °C, 81 % RH at 2026-12-03T14:00."

## If it does not work

- The HTTP node fails with a timeout: the cloud cannot reach Open-Meteo right now. Try again later, or continue with
  step 6.
- `ok` false: the answer has an `error` and a `reason`. Usually a typo in the path.
