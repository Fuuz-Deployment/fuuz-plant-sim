# Simulator opportunities: what the Fuuz gateway can read that we do not simulate yet

**Date:** 2026-11-29. **Sources:** the `DeviceDriver` and `DeviceSubscriptionType` models on the
`reactinfuuz / mesIsa95` tenant (service `application`), and the driver folders installed in the
running gateway container `plant-sim-gateway-1` (image `fuuz-device-gateway-server:pinned-20261005`,
`/fuuzdevicegateway/drivers/*/manifest.json`). Read only; nothing in the gateway was changed.

## 1. Every driver the gateway offers

| Driver id | Name | Type | In container | Simulated here |
|---|---|---|---|---|
| `opcuaClient` | OPCUA Client | opcua | 2026.9.1 | yes: `opcua-food-plant`, `opcua-mes` |
| `ethernetIpPlc` | Ethernet/IP PLC (Logix tags, st-ethernet-ip) | plc | 2026.9.1 | yes: `enip-logix` |
| `plcPCCC` | PCCC PLC (SLC 500 / MicroLogix / PLC-5 file addressing: `N7:`, `B3:`, `L` words) | pccc | 2026.9.1 | **no** |
| `modbusTCP` | Modbus TCP | modbus | 2026.9.1 | yes: `modbus-fanuc-robot`, `modbus-energy` |
| `mqttClient` | MQTT Client | mqtt | 2026.9.1 | yes: `mqtt-factory` (JSON UNS, VDA 5050) |
| `mqttSparkplugB` | MQTT Sparkplug B | mqttSparkplug | 2026.9.1 | yes: `mqtt-factory` |
| `mqttBroker` | MQTT Broker (gateway is the broker) | server | 2026.9.1 | partly: `mqtt-factory` could publish to it |
| `HTTPClient` | HTTP Client | http | 2026.9.1 | yes: `mtconnect-cnc` (edge poll flow); **new: `i3x-packaging`** |
| `HTTPServer` | HTTP Server (devices push to the gateway) | server | 2026.9.1 | **no** |
| `tcpSocket` / `TCPClient` | TCP Socket (gateway connects out) | tcp | 2026.9.1 (`TCPClient`) | **no** |
| `TCPServer` / `tcpServer` | TCP Server (devices connect in) | server | 2026.9.1 | **no** |
| `tcpPrinter` | TCP Printer (raw 9100) | printer | not installed | **no** |
| `nativePrinter` | Native Printer (OS spooler) | printer | not installed | n/a |
| `localFile` | Local File (watches a folder, chokidar) | file | 2026.9.1 | **no** |
| `microsoftSql` | Microsoft SQL | sql | 2026.9.1 | **no** |
| `postgreSql` / `mySql` | PostgreSQL / MySQL | sql | not installed | **no** |
| `oracledb` / `ibmdb2` / `sqlite` | Oracle / DB2 / SQLite | sql | 2026.9.1 | **no** |
| `influxdb` | InfluxDB | timeseries | not installed | **no** |
| `questdb` | QuestDB (ILP) | timeseries | 2026.9.1 | **no** |
| `natsClient` | NATS Client | nats | 2026.7.1 | **no** |
| `ignition` | Ignition (tag browse / read via a gateway-side connector) | ignition | 2026.9.1 | **no** |
| `sapRfc` | SAP RFC | remoteSystemCall | 2026.9.1 | no (needs SAP NW RFC SDK) |
| `lmStudioApi` | LM Studio API (OpenAI-style LLM) | lmStudioApi | 2026.7.1 | n/a (not equipment) |

Subscription types (`DeviceSubscriptionType`): `nodeValues` (OPC UA), `tagValues` (Logix),
`pcccTagValues`, `modbusValues`, `mqttTopics`, `mqttBrokerReceiveData`, `natsSubjects`,
`ignitionTagValues`, `httpEndpoint`, `tcpSocketReceiveData`, `tcpSocketSubscription`,
`fileSystemChange`. Every other driver (HTTP Client, SQL, time series, printers) is request /
response only, so it is read by a scheduled edge flow, as `mtconnect-cnc` does.

There is **no S7 and no MTConnect driver**: `s7-siemens` serves other clients (Kepware, Optix,
PLC4X), and MTConnect goes through HTTP Client. Notable gaps with a driver but no sim:
**PCCC, TCP socket / server, HTTP Server, Local File, SQL, time series, printers, NATS.**

## 2. Ranked list of new simulators

Effort: S ≈ 1–2 days on the shared core, M ≈ 3–5 days, L ≈ 1–2 weeks.

| # | App | Driver | Protocol | Equipment to imitate | Demo value | Effort |
|---|---|---|---|---|---|---|
| 1 | `i3x-packaging` (**built in this branch**) | HTTPClient + edge poll flow | CESMII i3X REST (JSON) | A contextualized packaging line: work cells, filler, capper, labeler, case packer, with SM Profile-style types | The only standards-based *contextualized* API in the family: types, hierarchy and history in one call; shows Fuuz consuming a CESMII / Smart Manufacturing information model | M |
| 2 | `modbus-energy` (**built**: Link150 + 4 × PM5560, ACS880 + FENA-21) | modbusTCP (`modbusValues`) | Modbus TCP | Schneider PowerLogic PM5560 power meters (float32 at 3000+), ABB ACS880 VFD (parameter-group registers), Watlow F4T temperature controller; one container, several unit ids | Energy per line / per part is the most asked-for demo; meters are on every plant floor; reuses `modbus-fanuc-robot`'s server | S |
| 3 | `pccc-slc` | plcPCCC (`pcccTagValues`) | EtherNet/IP encapsulation + PCCC (CIP Execute PCCC 0x4B), file addressing `N7:0`, `F8:3`, `B3:0/5`, `T4:2.ACC`, `ST`, `L` (MicroLogix) | Allen-Bradley SLC 5/05 and MicroLogix 1400 running an older line (conveyors, ovens) | Brownfield is the real sales story: "we read your 25-year-old SLC". The driver exists and nothing exercises it. Reuses `enip-logix` encapsulation and sessions | M |
| 4 | `tcp-scale-scanner` | tcpSocket / TCPClient (`tcpSocketReceiveData`) | Raw TCP, line protocols | Mettler Toledo IND570 terminal speaking MT-SICS (`S`, `SI`, `T`, `Z`; replies `S S 12.345 kg`), Cognex DataMan 370 pushing reads on TCP 23, Keyence SR-1000 | Checkweighing, fill-weight SPC and traceability scans are core MES demos; cheap and very believable | S |
| 5 | `openprotocol-torque` | tcpSocket | Atlas Copco Open Protocol (TCP 4545: MID 0001 start, 0060 last tightening subscribe, 0061 result, keep-alive 9999) | Atlas Copco Power Focus 6000 nutrunner on an assembly station | Torque / angle results per serial number: classic automotive traceability; Open Protocol is also used by Stanley, Desoutter, Bosch Rexroth | M |
| 6 | `localfile-cmm` | localFile (`fileSystemChange`) | File drops on a shared volume | Zeiss CMM (Calypso table-file `*_chr.txt` / `*_fet.txt`), Hexagon PC-DMIS CSV, a leak-test stand writing XML per part | Quality results into SPC without any PLC; shows the file watcher; trivial to build | S |
| 7 | `zpl-printer` | tcpPrinter (catalog; not installed in this gateway) | Raw TCP 9100, ZPL II; answers `~HS` host status | Zebra ZT411 label printer: accepts ZPL, shows the label in the UI, can go "paper out" / "head open" | Every MES demo prints a label; seeing it rendered closes the loop. Needs the driver added to the gateway | S |
| 8 | `sql-line-db` | microsoftSql (installed); postgreSql / mySql (catalog) | SQL Server TDS (an `mcr.microsoft.com/mssql/server` container) + a writer | A legacy "transaction manager" database: a PLC logging production counts, downtime events and recipe downloads into tables (FactoryTalk Transaction Manager / Wonderware-style) | Many plants already have this; shows Fuuz pulling incremental rows by key / timestamp | S |
| 9 | `http-push-vision` | HTTPServer (`httpEndpoint`) | HTTP POST to the gateway (webhooks) | A Cognex In-Sight / Keyence IV3 vision system posting pass / fail with an image URL; an AMR fleet manager posting mission events | Shows the push direction (device → gateway) that no sim covers; very small | S |
| 10 | `questdb-historian` | questdb / influxdb | QuestDB (PG wire + REST) or InfluxDB 2 | A plant historian pre-seeded with weeks of process data from the other sims | History backfill and analytics demos without waiting for data to accumulate | S |
| 11 | `opcua-molding` | opcuaClient | OPC UA + EUROMAP 77 / 83 (OPC 40077 / 40083) | Engel / Arburg injection molding machine with job and cycle parameters | A second, widely adopted companion spec; plastics is a big Fuuz vertical | M |
| 12 | `nats-uns` | natsClient (`natsSubjects`) | NATS core / JetStream | An edge UNS publishing on NATS subjects (as some edge stacks do instead of MQTT) | Niche today; cheap once `mqtt-factory`'s model is reused | S |
| 13 | Ignition | ignition (`ignitionTagValues`) | The driver's own Ignition connector (transport not confirmed) | Run a real Ignition Maker / trial container over the existing OPC UA sims rather than simulate it | "Fuuz above Ignition" is a common architecture; low build effort, needs a license decision | S (not a sim) |

**Not worth simulating:** SAP RFC (needs SAP's proprietary RFC SDK; mock at the flow level
instead), Oracle / DB2 (same story as SQL Server, rarer on the floor), LM Studio and the native
printer (not plant equipment).

## 3. Suggested order

1. `i3x-packaging` (this branch).
2. `modbus-energy` (built) and `tcp-scale-scanner`: small, reuse existing servers, big demo payoff.
3. `pccc-slc`: the one installed PLC driver with no simulator.
4. `openprotocol-torque`, `localfile-cmm`, `zpl-printer`: complete an assembly / quality / label story.
