# mqtt-auto-plant: acceptance checklist

`npm test -w @plant-sim/mqtt-auto-plant` covers the plant behaviour (fake clock, time acceleration)
and the MQTT side against an in-process aedes broker (MQTT 3.1.1). This list needs the real broker,
real consumers and the Fuuz gateway.

## 1. Stack
- [ ] `docker compose -p plant-sims -f apps/mqtt-auto-plant/docker-compose.yml up -d --build` (from `sims/`) starts
      `auto-broker` (172.30.0.95) and `mqtt-auto-plant` (172.30.0.94); the plant container is healthy.
- [ ] `curl http://localhost:7094/api/health` answers; the UI shows 23 devices and 240 tags live; Clients shows
      29 MQTT sessions (6 Sparkplug edge nodes, 23 UNS devices).
- [ ] `mosquitto_sub -h localhost -p 1885 -t 'acme/spartanburg/#' -v` shows ~250 retained topics at once and
      traffic every 5 s; `-t 'spBv1.0/ACME-Spartanburg/#'` shows births and DDATA.
- [ ] Restart `auto-broker`: sessions reconnect (bdSeq + 1), retained UNS values survive (persistence).

## 2. Fuuz gateway (mqttClient driver)
- [ ] Device: broker `mqtt://172.30.0.95:1883`, anonymous. Subscription `{ topics: ['acme/spartanburg/#'], payloadEncoding: 'json' }`
      delivers every message with its topic and parsed `{value, timestamp, quality, unit}`.
- [ ] The dashboard parser splits `acme/spartanburg/<area>/<device>/<metric>` correctly for metrics with `/`
      (`Station1/VIN`, `Latest/Station`, `Plant/OEE`).
- [ ] The 18 key topics of README § Fuuz subscriptions show live values; `Station1/VIN` changes every ~60 s.
- [ ] Run scenario **Andon: material shortage at CH-14**: andon station / reason update within 1 s (on change),
      `ga-line/StateText` goes `ANDON STOP` after the takt, back to `RUNNING` after 5 min.
- [ ] Run **Paint booth HVAC failure**: `booth-base/Humidity` climbs above 72, `plant/alarms/Latest/Text` shows the
      humidity alarm; `paint-line/FTT` drops over the next half hour.
- [ ] Subscription `{ topics: ['spBv1.0/ACME-Spartanburg/#'], payloadEncoding: 'json' }`: record what the driver does
      with protobuf payloads (error, raw bytes, or decoded).
- [ ] Network loss 60 s scenario: `_status` goes `{"value":"offline"}`, values return after the fault.

## 3. Sparkplug host (Ignition MQTT Engine or MQTT Explorer)
- [ ] Group `ACME-Spartanburg`, 6 edge nodes, 23 devices with units (engUnit) and the same values as UNS.
- [ ] Writing GA-LINE `TaktTime` (DCMD) changes the takt; the UNS `…/TaktTime` follows.
- [ ] Rebirth from the host → NBIRTH + DBIRTHs.

## Not covered (known gaps)
- One GA line (BMW-scale plants run several); PBS is FIFO, no build-sequence logic.
- Press panels are not consumed by BIW (the shops are linked only from body creation onwards).
- Weld schedules, booth windows and EOL limits are assumed values (PROTOCOL.md § 2).
