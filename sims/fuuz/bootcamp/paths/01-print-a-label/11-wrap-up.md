---
title: Wrap-up
minutes: 2
check: self.read
---
You connected a network printer to Fuuz and printed from live production data.

## What you learned

- A printer is a device like any other: a driver on the gateway and a small configuration.
- The gateway does the printing. Fuuz in the cloud never connects to the printer directly.
- Print once by hand before you automate. A failed manual print points at the printer path.
- An Integration flow starts from a device subscription. It runs for every value the gateway sends.

## Clean up

Leave everything as it is. Later courses do not use the printer. To stop the labels, switch
`labelsSignalFoodPlantOpcua` off.

## Go further

- Point the MQTT factory's part label at the printer: create the subscription `sims.simsMqttFactory.postproduction`
  and activate `labelsSignalMqttFactory` (see the Plant Sim Labels README).
- Edit the milk case design: add the lot number in larger type, save as a new version, and print again.
