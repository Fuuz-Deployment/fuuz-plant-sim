---
course: webApi
number: 7
courseTitle: Keyless web APIs
summary: Call a public weather API from the cloud with a Connection, then call the MES simulator's own REST API on the plant network through the gateway with an HTTP Client device.
sims: [opcua-mes]
packages: [Plant Sim OPC UA MES]
prereqs: [gateway.online, pkg.mes, device.mes, webApi.internet]
title: What you will build
minutes: 3
check: self.read
---
Fuuz calls web APIs from two places, and choosing the right one matters:

| From | Fuuz record | Use it for |
|---|---|---|
| The Fuuz cloud | **Connection** + **HTTP** node | Public APIs on the internet: weather, carriers, SaaS |
| The gateway, on the plant network | **HTTP Client device** + `HTTPRequest` | APIs the internet cannot reach: an MES, a scale, a local service |

You do one of each, both without API keys:

1. **Open-Meteo** (`https://api.open-meteo.com`), a free weather API that needs no key. Connection
   `bootcampOpenMeteo`, System flow `bootcampWeatherFetch`: the current temperature and humidity in Bardstown, KY.
2. **The MES simulator's REST API** at `http://172.30.0.12:8080`, reachable only from the plant network. HTTP Client
   device `Bootcamp: MES simulator REST API (HTTP Client)`, System flow `bootcampMesStatusFetch`: the simulator's state and uptime.

> Note: Part 1 needs the Fuuz cloud to reach the internet, which it normally does. If Open-Meteo is down or blocked
> where you are, skip steps 3 to 5. Part 2 works offline; it only needs the gateway and the plant network.
