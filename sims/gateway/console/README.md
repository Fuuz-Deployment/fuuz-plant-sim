# The sims gateway console (formerly netctl)

The console runs beside the shared sims gateway ([../install/docker-compose.yml](../install/docker-compose.yml), project
`fuuz-sims-gateway`) at `http://localhost:4860/ui`. It does three things:

1. **Fuuz connection**: where the gateway reaches Fuuz. *Direct* (the default) is right for the standard Fuuz cloud:
   pair the gateway to `acme.fuuz.app` and it calls `api.acme.fuuz.app`. *Through the proxy* is for a self-hosted or
   development Fuuz whose API is not at `api.<the address you sign in to>`, e.g. a developer box on a tailnet.
2. **WAN cut / restore** for the store-and-forward lessons (below).
3. **The store-and-forward queue**, live.

## Fuuz connection (`GET /proxy`, `PUT /proxy`)

| Field | What |
|---|---|
| `mode` | `direct` or `proxy` |
| `pairHost` | the Fuuz address you sign in to on the gateway (`https://` and paths are stripped) |
| `upstreamApi` | the host that really serves that Fuuz's API |
| `upstreamApp` | the host that serves the web app (default: `pairHost`) |
| `internalHost` | optional: the internal host name the tenant hands the gateway after sign-in |

In proxy mode the console writes, into the `proxy-config` volume:
- a `Caddyfile`: one site answering every name the gateway builds (`api.<pairHost>`, `api.<upstreamApi>`,
  `api.<internalHost>`, `<internalHost>`), forwarding to the real hosts (websockets included) with certificates from
  Caddy's own local CA (`tls internal`). On the internal host, `/subscription*` (the Socket.IO bus) goes to the API
  host and the rest to the app host. Caddy runs with `--watch`, so a change is live in seconds.
- a `hosts` file: those names point to the proxy (172.30.0.241). The stack's CoreDNS (172.30.0.242, the gateway's only
  resolver) reads it every 2 seconds and forwards every other name to Docker's DNS.

The gateway trusts Caddy's CA through `NODE_EXTRA_CA_CERTS`; the stack starts the gateway only after the CA exists.
A WAN cut also blocks the proxied hosts, so "cut the uplink" cuts a proxied Fuuz too. Without `PROXY_CONFIG_DIR`
(the older root stack) the page shows the settings read-only and `PUT /proxy` answers 400.

## WAN cut (the store-and-forward demo, PLAN §9)

netctl began as a small sidecar for the store-and-forward demo. It runs **inside the Fuuz gateway's
network namespace** (`network_mode: service:gateway`, `cap_add: [NET_ADMIN]`). When you cut the WAN, it
drops (or rejects) every packet the gateway sends to a public address. Traffic to private and local
ranges keeps flowing, so:

| Keeps working | Dies |
|---|---|
| OPC UA to `plant-sim:4850`, ILP/PG to `questdb:9000/8812` (compose network, 172.16/12) | the gateway's link to Fuuz (`*.fuuz.app`, `api.build.reactinfuuz…`) |
| Docker's embedded DNS (127.0.0.11), so names still resolve | an **already open** cloud WebSocket: its outbound packets are dropped too |
| the gateway UI on :5700 and netctl on :4860 from the host browser (replies to inbound connections are allowed whatever their source) | any other public egress, IPv4 and IPv6 |

That is how a real cable cut looks from the plant floor.

## API (port 4860, published on the `gateway` service)

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/wan` | | `{state:'up'\|'down', mode:'drop'\|'reject'\|null, since, rules:[…], ipv6:'available'\|'unavailable', autoRestoreAt, lastError}` |
| POST | `/wan` | `{state:'down', mode:'drop'\|'reject', autoRestoreSec?}` | the same as GET. `mode` defaults to `drop`. `autoRestoreSec` (1–86400) restores the WAN by itself, a safety net for demos. |
| POST | `/wan` | `{state:'up'}` | the same as GET |
| GET | `/health`, `/` | | `{ok, service:'plant-sim-netctl', state, mode}` |
| GET | `/buffer` | | the gateway's store-and-forward queue: `{available, backlog, queued, sent, oldest, newest, oldestAgeSec, inPerSec, outPerSec, subscriptions:[…], recent:[…], history:[{t, backlog}]}`. `?fresh` samples now. |
| GET | `/ui` | | a page with the WAN switch and the queue, live: open `http://localhost:4860/ui` |

- `rules` is read **live** from `iptables -S PSIM_WAN` / `ip6tables -S PSIM_WAN`, prefixed `ip4: ` / `ip6: `.
  It is `[]` while the WAN is up.
- `since` changes only when the state or mode actually changes. A repeated identical POST is a no-op.
- A bad body gets a 400. An iptables failure gets a 500 with `lastError` set, and the message names the command.
- If netctl restarts while the WAN is cut, it reads the namespace and reports `down` with the right mode.
  Set `WAN_RESTORE_ON_START=1` to restore on start instead.
- **drop** is the realistic choice: TCP connects hang until they time out, as with a cut cable. **reject**
  fails fast: TCP gets a RST, everything else gets ICMP admin-prohibited. Use it when you want the
  gateway's reconnect loop to spin visibly.

## Store-and-forward queue (`/buffer`, `/ui`)

With store and forward on, the gateway writes each value of the subscription to `subscriptionCache.db` (SQLite,
table `SubscriptionCache`: `id`, `subscription_id`, `occuredAt`, `data`) in its data directory and deletes the row
once Fuuz has it. So:

- **backlog** is the row count: values collected but not received by Fuuz;
- **queued** is `sqlite_sequence` for the table: every value ever queued; **sent** is queued minus backlog;
- **inPerSec** and **outPerSec** come from the last few samples (every 2 s; 30 minutes kept for the chart).

During a cut the backlog climbs at the subscription's rate and nothing goes out. After the restore it drains:
outPerSec jumps while the gateway replays in order, then both settle and the backlog returns to about 0.
**settled** is true while the backlog is 2 or less (one value in flight is normal). **lastDrain** sums up the last
backlog that built up and emptied again: `peak`, `values` sent from the peak, `bufferedSec` (start to peak) and
`drainSec` (peak to settled). On the bootcamp gateway a 91 s cut at one value a second drained in under 2 s.

The gateway registers a new subscription only when it syncs with Fuuz, so create the store-and-forward subscription
while the link is up, and restart the gateway if the queue stays empty (no `subscription_id` rows) before you cut.

netctl reads the file through a mount of the gateway's data directory (`GATEWAY_DATA_DIR`, compose mounts it at
`/gateway-data`). It opens the file read-only for each sample and closes it again, so it never holds a lock the
gateway waits on. A row whose subscription was deleted stays in the queue: it shows as a backlog that never drains.

## The rule set

Every rule lives in its own chain, **`PSIM_WAN`**, in the filter table, with one jump from the top of `OUTPUT`.
Print the exact commands with `npm run plan -- down drop` (or `down reject`, or `up`):

```
iptables -w -N PSIM_WAN 2>/dev/null || true
iptables -w -F PSIM_WAN
iptables -w -A PSIM_WAN -o lo -j RETURN
iptables -w -A PSIM_WAN -d 127.0.0.0/8    -j RETURN      # loopback
iptables -w -A PSIM_WAN -d 10.0.0.0/8     -j RETURN      # RFC1918
iptables -w -A PSIM_WAN -d 172.16.0.0/12  -j RETURN      # RFC1918 (Docker networks)
iptables -w -A PSIM_WAN -d 192.168.0.0/16 -j RETURN      # RFC1918
iptables -w -A PSIM_WAN -d 100.64.0.0/10  -j RETURN      # CGNAT / Tailscale
iptables -w -A PSIM_WAN -d 169.254.0.0/16 -j RETURN      # link-local
iptables -w -A PSIM_WAN -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY -j RETURN   # replies to inbound (UI)
iptables -w -A PSIM_WAN -j DROP                          # reject mode: -p tcp REJECT tcp-reset, then REJECT icmp-admin-prohibited
iptables -w -C OUTPUT -j PSIM_WAN 2>/dev/null || iptables -w -I OUTPUT 1 -j PSIM_WAN
```
(Each rule also has a `-m comment --comment 'plant-sim netctl: …'`. Set `NETCTL_COMMENTS=0` if the kernel
lacks `xt_comment`.) IPv6 is the same with `::1/128`, `fc00::/7`, `fe80::/10` and **`ff02::/16`**.
ff02::/16 is link-local multicast. Without it, neighbour discovery fails and even fc00::/7 neighbours
become unreachable. Reject uses `icmp6-adm-prohibited`.

**Up** removes every `OUTPUT -j PSIM_WAN` jump (in a loop, so a stray duplicate goes too), then flushes and
deletes the chain. Down twice changes nothing. Switching drop to reject refills the chain, so rules never
stack. Up leaves the namespace exactly as it was. `test/netctl.test.mjs` proves all three against an
in-memory model of the filter table that fails the way iptables fails.

**Why OUTPUT only.** The gateway is an endpoint, not a router, so its cloud traffic is generated locally.
Matching on the *original* direction is what kills an open WebSocket. A blanket `ESTABLISHED` accept would
leave it up. `--ctdir REPLY` keeps only the connections that someone opened *to* the gateway.

**Backend.** The Alpine image uses `iptables-nft`. Inside the gateway's namespace that coexists with whatever
the host uses, because Docker's own rules there are NAT rules for the embedded DNS. If you want everything on
legacy, set `IPTABLES=iptables-legacy IP6TABLES=ip6tables-legacy`. If IPv6 is disabled in the namespace
(the Docker default), `ip6tables` cannot initialise. netctl then reports `ipv6:'unavailable'` and cuts IPv4
only, which is fine because there is no IPv6 egress to cut.

## Cloud hosts on a private path (`CLOUD_HOSTS`)
The allow list keeps private and CGNAT ranges reachable, including **100.64.0.0/10, which is
Tailscale**. The self-hosted reactinfuuz instance (mesIsa95) is reached over the tailnet, so a plain
cut would leave the Fuuz link up.
- `CLOUD_HOSTS` is a comma list of hostnames, IPs or CIDRs. In compose it is derived from the
  fuuz-proxy `.env` values: `api.<FUUZ_PAIR_HOST>`, `<FUUZ_INTERNAL_HOST>` (both resolve to
  fuuz-proxy's private address inside the gateway netns), the real API and app hosts, and
  `FUUZ_CLOUD_HOSTS_EXTRA`.
- On `POST /wan down`, the hostnames are resolved **while the link is still up**, and the addresses
  are blocked **before** the allow rules, with the same drop or reject verdict.
- `GET /wan` reports `cloudHosts`, the resolved `cloud` addresses and `cloudUnresolved`. An
  unresolved host is a warning, not a failure.
- Hostnames are re-resolved at every cut.

Tested: netctl/test, "CLOUD_HOSTS: a Fuuz instance on the tailnet is cut…".

## Host test (docker; run these on the host, not in the build container)

```bash
cd external/plant-sim/docker
docker compose --profile gateway up -d --build gateway netctl plant-sim questdb

# 0. baseline: from INSIDE the gateway's netns everything answers
docker compose exec netctl sh -c '\
  curl -sS -o /dev/null -w "cloud %{http_code}\n" --max-time 8 https://api.build.reactinfuuz.com/ ; \
  curl -sS -o /dev/null -w "sim   %{http_code}\n" --max-time 5 http://plant-sim:4851/ ; \
  curl -sS -o /dev/null -w "qdb   %{http_code}\n" --max-time 5 http://questdb:9000/'
#   expect: cloud 2xx/3xx/4xx (any HTTP code = reachable), sim 200, qdb 200

# 1. cut the WAN (drop)
curl -sS -X POST localhost:4860/wan -H 'content-type: application/json' -d '{"state":"down","mode":"drop"}' | jq .
curl -sS localhost:4860/wan | jq '{state,mode,since,n:(.rules|length),ipv6}'

# 2. prove it: the cloud times out, the plant and QuestDB still answer
docker compose exec netctl sh -c '\
  curl -sS -o /dev/null -w "cloud %{http_code}\n" --max-time 8 https://api.build.reactinfuuz.com/ ; echo "cloud exit $?" ; \
  curl -sS -o /dev/null -w "sim   %{http_code}\n" --max-time 5 http://plant-sim:4851/ ; \
  curl -sS -o /dev/null -w "qdb   %{http_code}\n" --max-time 5 http://questdb:9000/'
#   expect: cloud exit 28 (timeout) [or 7 in reject mode], sim 200, qdb 200
docker compose exec netctl iptables -S PSIM_WAN        # the live rules
docker compose exec netctl iptables -S OUTPUT          # exactly one "-A OUTPUT -j PSIM_WAN"
curl -sS -o /dev/null -w "gateway UI %{http_code}\n" http://localhost:5700/   # still reachable from the host

# 3. reject mode fails fast instead
curl -sS -X POST localhost:4860/wan -H 'content-type: application/json' -d '{"state":"down","mode":"reject"}' | jq .mode
docker compose exec netctl sh -c 'time curl -sS --max-time 8 https://api.build.reactinfuuz.com/ -o /dev/null; echo exit $?'
#   expect: exit 7 (connection refused by RST) within milliseconds

# 4. restore and check there is no residue
curl -sS -X POST localhost:4860/wan -H 'content-type: application/json' -d '{"state":"up"}' | jq .
docker compose exec netctl sh -c 'iptables -S | grep -c PSIM_WAN; ip6tables -S 2>/dev/null | grep -c PSIM_WAN'   # expect 0 and 0
docker compose exec netctl curl -sS -o /dev/null -w "cloud %{http_code}\n" --max-time 8 https://api.build.reactinfuuz.com/
```
Replace `api.build.reactinfuuz.com` with the cloud host your gateway pairs with (it is in the gateway's
`appData/config.json`). Any public HTTPS host works for the reachability check.

While the WAN is cut, the gateway UI should show the cloud connection down. Subscription B's store-and-forward
should queue, and QuestDB ingest should stay flat (collector `/stats` `rowsPerSec`).

## Fallback: `docker network disconnect`

Use this if NET_ADMIN or iptables is not available on the host's Docker:
```bash
docker network disconnect plant-sim_default plant-sim-gateway-1      # cut (container name: docker compose ps)
docker network connect    plant-sim_default plant-sim-gateway-1      # restore
```
**Trade-off.** Disconnecting the network takes *every* interface the gateway has on that network. The cloud
link dies, and so does OPC UA to plant-sim and the QuestDB writes. Local collection stops, which is not what
a WAN outage looks like. Published ports go too, so the gateway UI on :5700 and netctl on :4860 become
unreachable from the host for the whole outage. On reconnect the container usually gets the same IP, but
names re-resolve. The demo then shows "gateway isolated", not "cloud cut". Prefer netctl. Fall back only to
prove store-and-forward replay itself.
