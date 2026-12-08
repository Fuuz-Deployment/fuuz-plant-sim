/*
 * What a simulator's compose file may ask Docker for.
 *
 * The launch panel holds the Docker socket and runs compose files it downloads from the release. A file that was
 * tampered with must not turn an Install or Update click into control of the computer, so before anything is pulled or
 * started the panel has Docker normalise the file (`docker compose config --format json`: anchors, merges, variables
 * and short forms all resolved) and checks the result here. A simulator is: images from the release's registry (and
 * the few public images the simulators use), named volumes, published ports, the plant-floor network. Nothing of the
 * host: no bind mounts, no host namespaces, no extra capabilities or devices, no builds.
 *
 * composeViolations(config, { registries }) → [ 'service x: …', … ]  (empty = allowed)
 */
import crypto from 'node:crypto';

export const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
export const SIM_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/* public images the simulators' stacks use besides the release's own */
const PUBLIC_IMAGES = [/^busybox:[\w.-]+$/, /^eclipse-mosquitto:[\w.-]+$/, /^questdb\/questdb:[\w.-]+$/];
const TAGGED = /^plant-sim-[a-z0-9-]+(:[\w.-]+)?(@sha256:[a-f0-9]{64})?$/;

/* the one privileged helper: the historian raises vm.max_map_count for QuestDB before it starts, and nothing else */
const SYSCTL_HELPER = ['sh', '-c', '[ $(cat /proc/sys/vm/max_map_count) -ge 1048576 ] || sysctl -w vm.max_map_count=1048576 || true'];
const sysctlHelper = s => /^busybox:[\w.-]+$/.test(s.image || '') && JSON.stringify(s.command).replaceAll('$$', '$') === JSON.stringify(SYSCTL_HELPER)   /* compose prints $ as $$ */
  && !s.entrypoint && !(s.volumes || []).length && !(s.ports || []).length;

const has = v => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);

export function imageAllowed(image, registries = ['ghcr.io/fuuz-deployment']) {
  if (typeof image !== 'string') { return false; }
  if (PUBLIC_IMAGES.some(rx => rx.test(image))) { return true; }
  return registries.some(r => { const p = r.replace(/\/+$/, '').toLowerCase() + '/'; return image.startsWith(p) && TAGGED.test(image.slice(p.length)); });
}

export function composeViolations(config, { registries } = {}) {
  const out = [];
  if (!config || typeof config !== 'object' || !config.services || typeof config.services !== 'object' || !Object.keys(config.services).length) { return ['no services']; }
  for (const k of ['configs', 'secrets']) { if (has(config[k])) { out.push(`top-level ${k} are not allowed`); } }
  for (const [name, v] of Object.entries(config.volumes || {})) {
    if (v && (has(v.driver_opts) || (v.driver && v.driver !== 'local'))) { out.push(`volume ${name}: only plain named volumes are allowed`); }
  }
  for (const [name, n] of Object.entries(config.networks || {})) {
    if (n && n.driver && !['bridge'].includes(n.driver)) { out.push(`network ${name}: driver ${n.driver} is not allowed`); }
  }
  for (const [name, s] of Object.entries(config.services)) {
    const bad = m => out.push(`service ${name}: ${m}`);
    if (!s || typeof s !== 'object') { bad('not a service'); continue; }
    if (!imageAllowed(s.image, registries)) { bad(`image ${s.image ?? '(none)'} is not one of the release's`); }
    if (has(s.build)) { bad('builds are not allowed'); }
    if (s.privileged && !sysctlHelper(s)) { bad('privileged is not allowed'); }
    if (has(s.network_mode) && !['bridge', 'none'].includes(s.network_mode)) { bad(`network_mode ${s.network_mode} is not allowed`); }
    for (const k of ['pid', 'ipc', 'uts', 'userns_mode', 'cgroup', 'cgroup_parent', 'runtime', 'cap_add', 'devices', 'device_cgroup_rules', 'security_opt', 'volumes_from', 'extends', 'configs', 'secrets', 'credential_spec', 'gpus', 'group_add']) {
      if (has(s[k])) { bad(`${k} is not allowed`); }
    }
    for (const v of s.volumes || []) {
      const type = typeof v === 'string' ? 'bind?' : v?.type;
      if (!['volume', 'tmpfs'].includes(type)) { bad(`only named volumes may be mounted (found ${typeof v === 'string' ? v : `${type} ${v?.source ?? ''}`.trim()})`); }
      else if (type === 'volume' && !/^[\w][\w.-]*$/.test(String(v.source || ''))) { bad(`volume source ${v.source} is not a volume name`); }
    }
    const sysctls = Array.isArray(s.sysctls) ? s.sysctls.map(x => String(x).split('=')[0]) : Object.keys(s.sysctls || {});
    for (const k of sysctls) { if (!k.startsWith('net.')) { bad(`sysctl ${k} is not allowed`); } }
  }
  return out;
}
