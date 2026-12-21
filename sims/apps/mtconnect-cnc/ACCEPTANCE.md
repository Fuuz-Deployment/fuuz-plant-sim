# mtconnect-cnc acceptance (run on the host)

Start: turn it on in the fuuz-sim dashboard, or from source `npm start` with the environment in install/sim.json.
Agents: FANUC lathe `http://localhost:5021`, Haas VF-2 `:5022`, Haas ST-20 `:5023`, Mori NHX 5000 `:5024`; from
the Fuuz gateway (in Docker) the same ports on `host.docker.internal`.

## 1. Any HTTP client (curl / browser)
- [ ] `/probe` on each machine: FANUC shows an Agent device + Device `LATHE-01` (schema 2.0); Haas
      shows `sender="NGC"`, `version="1.2.0.1.2"`, `bufferSize="333"`, Device `VF-2` uuid `000`;
      Mori shows schema 1.3, Device `NHX5000`, `DMG…` ids, no Agent device.
- [ ] `/current`, `/<device name>/current`, `/sample?from=<n>&count=100`; `curl -N "/sample?interval=1000"` streams.
- [ ] `/current?path=//DataItem[@type="EXECUTION"]` returns only execution.

## 2. Fuuz gateway MTConnect driver
- [ ] Connects to each agent URL; device browse lists the data items from `/probe`.
- [ ] Execution, part count, spindle speed and position update.
- [ ] Raise an alarm in the UI (Alarms → Raise; FANUC `OT0500`, Haas `A1_108`, Mori `S01_0052`):
      the condition shows Fault with the native code; clearing returns Normal.
- [ ] Faults → Comm loss: values go UNAVAILABLE in the gateway, then recover.
- [ ] Faults → Power off: the gateway reports the agent unreachable; power on: it reconnects
      (new instanceId) without manual action.
- [ ] Rename the device: the gateway re-probes (new instanceId) and sees the new name.
- [ ] Haas with Protocol settings → streaming `refuse`: the gateway still works by polling (or
      note that it cannot; that is the reported real Haas behavior).

## 3. Other clients (where available)
- [ ] Kepware / TOP Server MTConnect Client: automatic tag generation from probe, CURRENT reads.
- [ ] MTConnect.NET (not available in this environment, not run): streaming and polling modes,
      instanceId change handling after a rename or power cycle.
- [ ] cppagent's own viewer: `http://localhost:5021/` styles (FANUC / Mori presets, only where cppagent is installed).

## Verified here (not on the host)
- `npm test`: Haas-style agent end to end over HTTP, SHDR adapter against a fake agent, preset
  validation and cppagent file generation; 2 cppagent tests where `mtcagent` is installed (cppagent path:
  probe, live values, alarm → Fault 500, adapter drop → UNAVAILABLE, rename → new instanceId).
- Not verified: any Fuuz driver, Kepware, MTConnect.NET, a real Haas / MAPPS capture.
