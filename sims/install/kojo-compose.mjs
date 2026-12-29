/*
 * kojo-compose.mjs: kojo.compose.yml, the whole suite in Docker from one file: Fuuz Kōjō (../kojo/Dockerfile), the Fuuz
 * gateway stack and the MQTT broker. Made from the gateway's and the broker's own compose files, so there is no second
 * copy of either. What differs from running the app on the computer itself:
 *   - host.docker.internal, the name every Fuuz package uses for a simulator, is the Kōjō container (KOJO_IP)
 *   - the app points the simulators at the broker's container (binary/src/hub.mjs simEnv), not at localhost:1883
 *   - the EtherNet/IP PLCs' addresses (198.18.0.x) are on a network of their own that the gateway joins
 *   - this file creates its networks; plant-floor gets addresses of its own (SUBNET), because Docker refuses a second
 *     network on those of the plant-floor network that gateway.compose.yml and broker.compose.yml use
 * Every replacement must match exactly once, so a change in either source file that this does not follow stops the build.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIMS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHARED = '172.30.0.', SUBNET = '172.30.1.';
export const KOJO_IP = SUBNET + '50';
const PLC_PORT = 44818;
/* the dashboard and the control API: whoever reaches them controls Kōjō, so they are published on this computer only */
const OWN = [4851, 4880];

function once(text, from, to) {
  const n = text.split(from).length - 1;
  if (n !== 1) { throw new Error(`kojo.compose.yml: expected once, found ${n} times: ${from.trim().split('\n')[0]}`); }
  return text.replace(from, () => to);
}
const lf = file => fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
/* the text between two lines, the first included */
function block(text, start, end) {
  const a = text.indexOf(start), b = text.indexOf(end, a);
  if (a < 0 || b < 0) { throw new Error(`kojo.compose.yml: no block from ${start.trim()} to ${end.trim()}`); }
  return text.slice(a, b);
}

/* The ports Kōjō publishes on this computer: its own, and every simulator's. Not the PLCs' (their driver needs an address,
   not a port) and none below 1024 (S7's 102), which Docker may not be allowed to open: the gateway reaches both anyway. */
export function kojoPorts(apps = path.join(SIMS, 'apps')) {
  const sims = fs.readdirSync(apps).filter(id => !id.startsWith('_')).map(id => path.join(apps, id, 'install', 'sim.json')).filter(f => fs.existsSync(f));
  const ports = sims.flatMap(f => JSON.parse(fs.readFileSync(f, 'utf8')).ports).filter(p => p >= 1024 && p !== PLC_PORT);
  return [...new Set([4850, ...OWN, ...ports])].sort((a, b) => a - b);
}

export function kojoCompose({ gateway = lf(path.join(SIMS, 'gateway/install/docker-compose.yml')), broker = lf(path.join(SIMS, 'broker/install/docker-compose.yml')), image = 'ghcr.io/fuuz-deployment/plant-sim-kojo', tag = 'latest', ports = kojoPorts() } = {}) {
  const mqtt = block(broker, '  mqtt-broker:\n', '\nvolumes:');

  const kojo = `  kojo:
    image: \${KOJO_IMAGE:-${image}:${tag}}
    container_name: fuuz-kojo
    init: true
    stop_grace_period: 30s
    logging: { driver: json-file, options: { max-size: "10m", max-file: "3" } }
    cap_add: ["NET_ADMIN"]          # only to add the PLCs' addresses to its own network interface
    # this computer only; SIMS_BIND=0.0.0.0 opens the simulators, their pages and the MQTT broker (no password) to the
    # network, never Kōjō's dashboard and control API. The gateway and its console have GATEWAY_BIND.
    # A port that another program here uses: delete its line, the gateway reaches the simulator without it
    ports:
${ports.map(p => `      - "${OWN.includes(p) ? '127.0.0.1' : '\${SIMS_BIND:-127.0.0.1}'}:${p}:${p}"`).join('\n')}
    environment:
      GATEWAY_PORT: "\${GATEWAY_PORT:-5990}"          # for its links to the gateway's page
    volumes: ["kojo-data:/data"]
    networks:
      plant-floor: { ipv4_address: ${KOJO_IP} }
      plcs: { ipv4_address: 198.18.0.31 }
    restart: unless-stopped

`;

  let out = gateway.slice(gateway.indexOf('\nservices:\n') + 1);
  out = once(out, 'services:\n', 'services:\n' + kojo + mqtt + '\n');
  /* the comment above it is about simulators on the computer itself */
  out = once(out, block(out, '    # the plant-sim engine (the fuuz-sim executable', '    volumes:\n      - gateway-data:/root'), `    # the name every simulator's Fuuz package uses: here, the Kōjō container\n    extra_hosts: ["host.docker.internal:${KOJO_IP}"]\n`);
  out = once(out, '      plant-floor: { ipv4_address: 172.30.0.240, aliases: [sims-gateway] }\n', '      plant-floor: { ipv4_address: 172.30.0.240, aliases: [sims-gateway] }\n      plcs: { ipv4_address: 198.18.0.240 }\n');
  /* here the gateway reaches the PLCs on the plcs network, whatever SIMS_HOST says */
  out = once(out, block(out, '      # simulators on another computer:', '      # always cut'), '');
  out = once(out, '\nvolumes:\n  gateway-data:', '\nvolumes:\n  kojo-data:\n  broker-data:\n  gateway-data:');
  out = once(out, '  plant-floor: { external: true }', '  plant-floor: { ipam: { config: [{ subnet: 172.30.0.0/24 }] } }\n  plcs: { ipam: { config: [{ subnet: 198.18.0.0/24 }] } }');
  /* GATEWAY_PORT changes the published port only: Kōjō finds the gateway on 5990, and the port can change after the first start */
  out = once(out, '      GATEWAY_PORT: "${GATEWAY_PORT:-5990}"\n', '      GATEWAY_PORT: "5990"\n');
  out = once(out, ':${GATEWAY_PORT:-5990}:${GATEWAY_PORT:-5990}"', ':${GATEWAY_PORT:-5990}:5990"');
  out = out.replaceAll(SHARED, SUBNET);

  return `# Fuuz Kōjō, the Fuuz device gateway and the MQTT broker in Docker, from this one file:
#
#   docker compose -f kojo.compose.yml up -d
#
#   Kōjō          http://localhost:4880     install simulators and turn them on
#   the gateway   http://localhost:5990     sign in to Fuuz once; it pairs as sims-gateway
#   its console   http://localhost:4860/ui
#
# Use this file or the Kōjō app with gateway.compose.yml and broker.compose.yml, not both: they use the same ports.
# After a restart, the simulators that were on start again by themselves. They and the pairing are in volumes: \`down\`
# keeps them, \`down -v\` deletes them. Update: \`down\`, put the new release's file in this one's place, \`pull\`, \`up -d\`.
#
# Generated by sims/install/kojo-compose.mjs in Fuuz-Deployment/fuuz-plant-sim; the comments in each service are there too.

name: fuuz-kojo

${out.trimEnd()}
`;
}
