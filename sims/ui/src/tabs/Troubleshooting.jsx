import React, { useEffect, useMemo, useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { api } from '../lib/live.js';
import { gatewayLink } from '../lib/gateway.js';
import { Card, CardGrid, MONO, PageHead, Pill, TextIn } from '../components.jsx';

/*
 * Troubleshooting: live checks for this simulator, then what goes wrong in practice and how to fix it,
 * from installs and test runs, then limits worth knowing.
 * Every simulator shows it; the gateway checks appear only when it was installed with a gateway (meta.fuuz).
 */

const C = ({ children }) => <Box component="code" sx={{ ...MONO, px: 0.5, borderRadius: 0.5, bgcolor: 'var(--mes-bg-hover)' }}>{children}</Box>;

/* symptom → cause → fix, grouped by where the problem shows */
const TOPICS = [
  {
    area: 'Simulator',
    items: [
      { s: 'The simulator does not start: a port is in use', c: 'Another program, or a second copy of the simulator, listens on one of its ports.', f: <>Fuuz Kōjō → All simulators → Ports lists every port, and the simulator&apos;s Logs tab says which one failed. Stop the other program, then start the simulator again.</> },
      { s: <>Windows: <C>EACCES</C> or <C>permission denied</C> on a port although nothing uses it</>, c: 'Windows reserves blocks of ports for Hyper-V and WSL, and the blocks move on each restart. A port inside one cannot be used even when nothing listens on it.', f: <>List the blocks with <C>netsh int ipv4 show excludedportrange protocol=tcp</C>. Restarting the computer usually moves them.</> },
      { s: 'This page does not open after the computer restarts', c: 'The simulators run in Fuuz Kōjō, and it is not running.', f: 'Open Fuuz Kōjō from its shortcut, then start the simulator there if it is stopped.' },
      { s: 'This page does not open from another computer', c: "A simulator started by Fuuz Kōjō shows its page only on the computer it runs on. Its protocol port does answer the network.", f: 'Open the page on the computer that runs Fuuz Kōjō.' },
      { s: 'An MQTT simulator says it cannot reach its broker', c: 'MQTT simulators publish to a broker, which runs apart from them.', f: <>Start the broker (Fuuz Kōjō → Help shows how), or point <C>BROKER_URL</C> at your own.</> }
    ]
  },
  {
    area: 'Gateway',
    items: [
      { s: 'The gateway does not start after the computer restarts', c: 'The Fuuz gateway runs in Docker, and Docker is not running.', f: <>Windows and macOS: start Docker Desktop. To make it automatic: Settings → General → <i>Start Docker Desktop when you sign in</i>. Linux: <C>sudo systemctl enable --now docker</C>.</> },
      { s: <>Linux on ARM (a Raspberry Pi, an ARM server): the gateway stops with <C>exec format error</C></>, c: 'The Fuuz gateway image is built only for Intel/AMD (amd64). Docker Desktop on a Mac emulates it by itself; Docker Engine on ARM Linux does not.', f: <>Install the amd64 emulator once with <C>docker run --privileged --rm tonistiigi/binfmt --install amd64</C>, then start the gateway again. It runs slower emulated.</> },
      { s: 'The gateway will not connect to Fuuz after signing in', c: 'Gateway images are built per Fuuz channel. A QA gateway connects to QA environments, a build gateway to build environments.', f: 'Use the gateway image for the channel of the environment you sign in to (QA or build). Ask us if you are not sure which you have.' },
      { s: 'Right after pairing the gateway has no drivers', c: 'Drivers are not in the image. The gateway downloads each one when the first device that needs it arrives from Fuuz.', f: "That is expected. Install the simulator's Fuuz package; the drivers install with its devices within a minute or two." },
      { s: 'Should I turn on automatic updates in the gateway?', c: 'In Docker, an update inside the container is lost when the container is recreated, and can leave it half-updated.', f: 'Keep automatic updates off.' },
      { s: 'The gateway is paired, the devices exist, but no data arrives', c: 'The gateway loads new devices when it starts, or the device address does not match where the gateway runs.', f: <>Restart the gateway after installing a package. The packages reach the simulators at <C>host.docker.internal</C>, which is right for a gateway in Docker on this computer. For a gateway installed on this computer without Docker use <C>127.0.0.1</C>, and for one on another computer this computer&apos;s network address, with the same port.</> },
      { s: 'A gateway on another computer cannot reach this simulator', c: 'A firewall on this computer blocks the port, or the two computers are on different networks.', f: <>Test from the gateway&apos;s computer: <C>Test-NetConnection &lt;this computer&gt; -Port &lt;port&gt;</C> in PowerShell, or <C>nc -vz &lt;this computer&gt; &lt;port&gt;</C> on macOS and Linux. If it fails, allow Fuuz Kōjō or the port in this computer&apos;s firewall.</> }
    ]
  },
  {
    area: 'Fuuz',
    items: [
      { s: 'After installing the base package, the simulator screens are nowhere to be found', c: 'Fuuz does not add you to the new role or move you to it during an install.', f: 'Open the Roles page, add yourself to the Plant Simulators role, refresh the browser, then choose Plant Simulators from the role menu.' },
      { s: 'Installing a package fails on its device subscriptions', c: 'The tenant has an older package of another simulator, with older versions of the parts they share.', f: 'Update the other simulators\' packages first, then install this one again.' }
    ]
  },
  {
    area: 'Data and store-and-forward',
    items: [
      { s: 'A Modbus value in Fuuz does not update every second', c: 'The Modbus driver publishes a register block only when its words change, whatever Continuous values says.', f: 'Expected. Change the value in the simulator (Tags or Scenarios) to see it arrive.' },
      { s: 'Store-and-forward subscriptions flood the gateway or the CPU sits high', c: 'With store-and-forward on, the gateway publishes on a timer; an update frequency of 0 makes that timer spin.', f: 'Set the update frequency to 1 second or more. Our store-and-forward subscriptions use continuous values at 1 s.' },
      { s: 'When the internet link drops, values stop arriving in Fuuz', c: 'The gateway cannot reach Fuuz. It keeps reading the simulator and queues the values of store-and-forward subscriptions until the link returns.', f: 'Once the link is back, the queued values arrive. Values from subscriptions without store-and-forward are not kept for the gap.' },
      { s: 'An OPC UA simulator stops accepting new subscriptions', c: 'The gateway opens one OPC UA session for every subscription.', f: 'Keep to the subscriptions the package creates; the simulators accept up to 2,000 sessions.' }
    ]
  },
  {
    area: 'Performance',
    items: [
      { s: 'The computer is slow with several simulators running', c: "The gateway's CPU grows with the number of values it reads and how often, not with the number of simulators. On Apple silicon the gateway is emulated, which costs more.", f: 'Stop the simulators you do not need in Fuuz Kōjō. A stopped simulator uses no CPU or memory.' },
      { s: 'The gateway stops or restarts though the computer has memory left', c: 'On Windows and macOS, Docker runs in a virtual machine with its own memory limit (on Windows, WSL 2 takes half the memory by default).', f: <>macOS: Docker Desktop → Settings → Resources → Memory. Windows: set <C>memory=</C> under <C>[wsl2]</C> in <C>%UserProfile%\.wslconfig</C>, then <C>wsl --shutdown</C> and start Docker again.</> }
    ]
  }
];

const CONCERNS = [
  ['The gateway runs slower on a Mac', 'The Fuuz gateway is built for Intel/AMD computers, so on Apple silicon it runs emulated (as on ARM Linux). Keep Docker Desktop → Settings → General → Use Rosetta for x86_64/amd64 emulation on.'],
  ['Keep the gateway name you were given', "The package's devices look for the gateway by the ID sims-gateway; a gateway paired under another name gets no devices."],
  ['A port can be unusable even when nothing uses it', 'Windows reserves blocks of ports that change on each restart. If a simulator reports a port problem with nothing running on it, see Simulator above.']
];

function Check({ label, tone, detail }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1.5, py: 0.75, borderBottom: '1px solid var(--mes-divider)', '&:last-child': { borderBottom: 0 } }}>
      <Box sx={{ flex: 'none', minWidth: 88 }}><Pill size="sm" tone={tone} dot>{tone === 'ok' ? 'OK' : tone === 'error' ? 'Problem' : 'Waiting'}</Pill></Box>
      <Box sx={{ minWidth: 0 }}>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>{label}</Typography>
        <Typography variant="body2" color="text.secondary">{detail}</Typography>
      </Box>
    </Box>
  );
}

function Item({ s, c, f }) {
  return (
    <Box sx={{ py: 1.25, borderBottom: '1px solid var(--mes-divider)', '&:last-child': { borderBottom: 0 } }}>
      <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>{s}</Typography>
      <Box sx={{ display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 1.5, rowGap: 0.5, fontSize: 13, lineHeight: 1.55 }}>
        <Typography variant="caption" color="text.secondary" sx={{ pt: 0.25 }}>Why</Typography>
        <Typography variant="body2" color="text.secondary">{c}</Typography>
        <Typography variant="caption" color="text.secondary" sx={{ pt: 0.25 }}>Fix</Typography>
        <Typography variant="body2">{f}</Typography>
      </Box>
    </Box>
  );
}

/* plain text of a topic, for the filter */
const text = n => (n == null || typeof n === 'boolean' ? '' : typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(text).join(' ') : n.props ? text(n.props.children) : '');

export default function Troubleshooting({ state }) {
  const f = state.meta?.fuuz;
  const [status, setStatus] = useState(null);
  const [q, setQ] = useState('');

  useEffect(() => {
    if (!f) { return undefined; }
    let alive = true;
    const poll = async () => { try { const s = await api('GET', '/api/fuuz/status'); if (alive) { setStatus(s); } } catch { if (alive) { setStatus(null); } } };
    poll();
    const t = setInterval(poll, 5000);
    return () => { alive = false; clearInterval(t); };
  }, [!!f]);

  const gw = status?.gateway;
  const endpoint = state.meta?.endpoints?.[0];
  const clients = state.clients || [];
  const link = gatewayLink(clients, state.meta);
  const checks = [
    { label: 'Simulator', tone: state.connected ? 'ok' : 'error', detail: state.connected ? `${state.device?.name || 'The simulator'} is running and this page is connected to it.` : 'This page cannot reach the simulator. Check that it is running in Fuuz Kōjō.' },
    endpoint && { label: 'Protocol endpoint', tone: state.connected ? 'ok' : 'warning', detail: <>{endpoint.label}: <C>{endpoint.url}</C> from this PC.</> },
    f && { label: 'Gateway', tone: !gw ? 'warning' : gw.up ? 'ok' : link.gateways.length ? 'warning' : 'error', detail: !gw ? 'Checking…' : gw.up ? `${f.gatewayName} answers.` : link.gateways.length ? 'No gateway answers on this computer, but a client reads this simulator: a gateway on another computer looks like this.' : `${f.gatewayName} does not answer${gw.error ? ` (${gw.error})` : ''}. It takes up to a minute to start; if it stays like this, check it in Docker.` },
    link.publisher ? { label: 'MQTT broker', tone: link.tone, detail: link.detail } : { label: 'Clients reading this simulator', tone: clients.length ? 'ok' : 'warning', detail: clients.length ? `${clients.length} connection${clients.length > 1 ? 's' : ''} (see Clients).` : 'No gateway or client is reading this simulator yet. That starts once the gateway is paired and its devices exist.' }
  ].filter(Boolean);

  const needle = q.trim().toLowerCase();
  const topics = useMemo(() => TOPICS.map(t => ({ ...t, items: t.items.filter(i => !needle || [i.s, i.c, i.f].map(text).join(' ').toLowerCase().includes(needle)) })).filter(t => t.items.length), [needle]);

  return (
    <Box>
      <PageHead title="Troubleshooting" question="Live checks for this simulator, the problems we have seen and how to fix them, and the concerns we know about." />
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <Card title="Live checks" hint="Refreshed every few seconds.">
          {checks.map(c => <Check key={c.label} {...c} />)}
        </Card>

        <Box><TextIn width={420} label="Filter" placeholder="e.g. port, role, Mac, store-and-forward" value={q} onChange={e => setQ(e.target.value)} /></Box>
        {topics.length === 0 && <Typography variant="body2" color="text.secondary">Nothing matches “{q}”.</Typography>}
        <CardGrid min={460}>
          {topics.map(t => (
            <Card key={t.area} title={t.area}>
              {t.items.map((i, n) => <Item key={n} {...i} />)}
            </Card>
          ))}
        </CardGrid>

        <Card title="Good to know" hint="Limits we know about today.">
          {CONCERNS.map(([title, d]) => (
            <Box key={title} sx={{ py: 1, borderBottom: '1px solid var(--mes-divider)', '&:last-child': { borderBottom: 0 } }}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>{title}</Typography>
              <Typography variant="body2" color="text.secondary">{d}</Typography>
            </Box>
          ))}
        </Card>
      </Box>
    </Box>
  );
}
