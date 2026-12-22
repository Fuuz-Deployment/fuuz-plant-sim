# Factory Sim Weigh Scale

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, listed separately.

An industrial weigh scale and filling terminal (MT-SICS compatible): a 60 kg stainless platform with 0.01 kg
divisions, units g, kg, lb, oz, t and a custom unit (pieces), motion detection, zero and tare, over and under capacity,
and a target with fine feed, spill and ± tolerance that sets a produce output once per fill. It speaks three terminal
protocols at once on TCP: MT-SICS compatible host commands, a continuous weight output stream and a shared-data
server, and Fuuz can write its setpoints back.

This is the **Industrial weigh scale** simulator (`weigh-scale`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite).
It runs on your own computer in the fuuz-sim app and has its page at http://localhost:7141. Nothing is installed into
Fuuz from here.

| Port | What | Variable |
|---|---|---|
| 7141 | The page, the control API and the scale's REST API (`/api/scale`) | `UI_PORT` |
| 4001 | MT-SICS compatible commands (`S`, `SI`, `SIR`, `Z`, `T`, `TA`, `TAC`, `D`, `DY`, `M21`, `I0`-`I4`, `@` ...) | `SICS_PORT` |
| 4002 | Continuous output: a frame 10 times a second (STX, status bytes A/B/C, weight, tare, CR, checksum) | `CONTINUOUS_PORT` |
| 1701 | Shared data: `read`, `write`, `callback` of named fields (`wt0101` gross ... `sp0105` target ...) | `SHARED_DATA_PORT` |

None of these ports is used by another simulator in the suite. [SIMULATOR.md](SIMULATOR.md) has every command, frame
and field.

## How the parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | Your computer, in the fuuz-sim app | [Factory Sim Weigh Scale](https://marketplace.fuuz.com/apps/factory-sim-weigh-scale) |
| Part 2 | Its Fuuz package, Plant Sim Weigh Scale | Your Fuuz tenant | Factory Sim Weigh Scale Package (listed separately) |
| Suite | The fuuz-sim app (installer, setup wizard, dashboard) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come from
the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator: pick
**Industrial weigh scale** in the setup wizard (it is in the Discrete bundle) and turn it on in the dashboard. Its page
is http://localhost:7141. The Fuuz device gateway (`sims-gateway`) runs in Docker and reaches the scale on the host at
`host.docker.internal`.

### Run from source (for developers)

Node.js 22.18 or later (it runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` type-checks it):

```
npm ci                                   # in sims/
PRESET=platform-scale-60kg UI_PORT=7141 SICS_PORT=4001 CONTINUOUS_PORT=4002 SHARED_DATA_PORT=1701 npm start
npm test                                 # unit, protocol, socket and Fuuz package tests
npm run e2e                              # starts it as fuuz-sim does, 3 fill cycles over every protocol, stops it
```

Without `UI_PORT` the page is on 8080; the other ports default to 4001, 4002 and 1701.

Try it from a terminal while it runs:

```
printf 'S\r\n' | nc localhost 4001                  # S S      12.34 kg
printf 'read wt0101 wt0103\r\n' | nc localhost 1701 # 00R001~12.34~kg~kg~~
nc localhost 4002 | xxd | head                      # continuous output frames
curl localhost:7141/api/scale                       # the whole status as JSON
```

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install **Factory Sim Weigh Scale Package** (Plant Sim Weigh Scale 1.0.0, the `.fuuz` in this folder) into the same
   tenant.
3. Open **Weigh Scale Dashboard** (`/simsScale/plantSimWeighScaleDashboard`). The **Native** tab shows weight,
   stability, unit, tare, the target band, the produce output, the fill count and the event history, live every 2 s.

**Writing back from Fuuz.** The dashboard's **Scale settings** tab is a native form on the scale's current settings:
target, fine feed, spill, tolerance + and -, tolerance mode, display unit, motion band and motion period, plus Tare,
Zero, Clear tare, a preset tare and Reset produce latch. Each button runs the System flow `simsScaleWrite`, which calls
the scale through the gateway (HTTP Client device `simsScaleRest`, `PUT /api/scale/settings` or the action's `POST`),
then reads the scale again (`GET /api/scale`) and answers **confirmed** only when the read-back shows the write. The
same flow can be called from any other flow: `{ "action": "settings", "target": 20, "tolPlus": 0.1 }` returns
`{ ok, confirmed, readBack, mismatches, text }`. The scale's own validation applies (a motion period of 99 s is
refused, and nothing changes). The [package README](fuuz/README.md) lists every record.

On Windows, a first run may ask to allow Node.js through the firewall: allow it on private networks, or the gateway
container cannot read port 7141.

For development, demos and training, not for production use. "MT-SICS compatible" means it answers the commands listed
in SIMULATOR.md in that command set's format; it is not affiliated with, or a product of, any scale maker.

## The simulator's source

`src/` is the simulator (TypeScript on the suite's SDK in `sims/core`), `test/` its tests, `fuuz/` the builder of its
Fuuz package, `tools/e2e.mjs` the end-to-end run. See [SIMULATOR.md](SIMULATOR.md) for the device and its protocols.
