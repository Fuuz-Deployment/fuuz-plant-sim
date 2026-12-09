// The MQTT explorer behind the panel's MQTT tab: MQTTX Web (github.com/emqx/MQTTX, Apache-2.0), copied into the portal
// image (docker-compose.yml) and served by the portal's Caddy on its own port, because its pages load assets from "/".
// The brokers' websocket listeners are proxied on that same port under /mqtt/<id>, so a browser connects to the host
// it already has (localhost, the LAN name or the tailnet name) and needs no other port, over Tailscale too.
//
//   brokers(env)          -> [{ id, title, service, path, wsPort, tcpPort, target }]
//   caddyRoutes(up, list) -> Caddyfile lines: one handle_path per broker (websockets pass through reverse_proxy), to
//                            the broker's plant-floor address (target) or, with up set, to its wsPort on host `up`
// target: the broker's websocket listener on the plant-floor network, where the portal (which joins that network)
// reaches it while the published ports are bound to the Docker host's loopback (SIMS_BIND).

export const MQTTX_PORT = 8096;

export function brokers(env = process.env) {
  return [
    { id: 'factory', title: 'MQTT factory + AMR fleet broker', service: 'mqtt-broker', path: '/mqtt/factory', wsPort: +(env.MQTT_BROKER_WS_PORT || 9001), tcpPort: +(env.MQTT_BROKER_PORT || 1883), target: '172.30.0.51:9001' },
    { id: 'auto', title: 'Auto plant broker', service: 'auto-broker', path: '/mqtt/auto', wsPort: +(env.AUTO_BROKER_WS_PORT || 9002), tcpPort: +(env.AUTO_BROKER_PORT || 1885), target: '172.30.0.95:9001' },
  ];
}

export function caddyRoutes(upstream, list = brokers()) {
  return list.map(b => `\thandle_path ${b.path}* {\n\t\treverse_proxy ${upstream ? `${upstream}:${b.wsPort}` : b.target}\n\t}`);
}

/* the MQTTX listener: the brokers under /mqtt/<id>, the app (a single-page app) everywhere else, compressed (its main
   bundle is ~39 MB raw, which matters on a phone) */
export function caddyMqttx(upstream, list = brokers(), port = MQTTX_PORT) {
  return [`:${port} {`, ...caddyRoutes(upstream, list), '\thandle {', '\t\tencode zstd gzip', '\t\troot * /mqttx', '\t\ttry_files {path} /index.html', '\t\tfile_server', '\t}', '}'];
}
