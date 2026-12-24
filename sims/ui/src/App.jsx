import React, { useEffect, useState, useCallback } from 'react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import useMediaQuery from '@mui/material/useMediaQuery';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { KitTheme } from './kit/theme/kitTheme';
import { SideNav } from './kit/components/Navigation';
import { ToastProvider, useToast } from './kit/components/Feedback';
import { StatusDot } from './kit/components/Status';
import { Icon } from './kit/components/icons';
import { useLive } from './lib/live.js';
import { Banner, DialogsProvider, fmtDuration, isEnterprise } from './components.jsx';
import { BRAND, FONTS, NAV, VARIANT, navTheme, navVars } from './theme/fuuzBrand.js';
import { BrandBadge, stateTone } from './theme/BrandBadge.jsx';
import { gatewayLink } from './lib/gateway.js';
import Device from './tabs/Device.jsx';
import LiveView from './tabs/LiveView.jsx';
import Browser from './tabs/Browser.jsx';
import Tags from './tabs/Tags.jsx';
import Faults from './tabs/Faults.jsx';
import Alarms from './tabs/Alarms.jsx';
import Scenarios from './tabs/Scenarios.jsx';
import Postings from './tabs/Postings.jsx';
import Clients from './tabs/Clients.jsx';
import Log from './tabs/Log.jsx';
import Config from './tabs/Config.jsx';
import Connect from './tabs/Connect.jsx';
import Troubleshooting from './tabs/Troubleshooting.jsx';

/*
 * The simulator in the Kōjō frame, the same look as the Kōjō hub (binary/src/hub.html): the Fuuz violet top bar with the
 * Fuuz wordmark, the device name, status badges, the gateway heartbeat and a live pulse; the shared-ui SideNav on
 * desktop and a scrolling tab strip on phones; the page on the kit's page surface; a status footer. Everything inside
 * follows the kit, themed by the Kōjō token variant (theme/fuuzBrand.js: amber + charcoal, Roboto, light and dark).
 * Connect to Fuuz appears only when the sim was installed with a gateway (meta.fuuz).
 * Enterprise systems (the SAP simulators) drop the device-only pages (device: true) and use enterpriseLabel.
 */
const PAGES = [
  { id: 'connect', label: 'Connect to Fuuz', icon: 'link', C: Connect, fuuz: true, section: 'fuuz' },
  { id: 'view', label: 'Live View', enterpriseLabel: 'System View', icon: 'eye', C: LiveView, section: 'simulate' },
  { id: 'device', label: 'Device & Rates', enterpriseLabel: 'System & Users', enterpriseIcon: 'building', icon: 'machine', C: Device, section: 'simulate' },
  { id: 'browse', label: 'Tag Browser', icon: 'folder', C: Browser, section: 'simulate', device: true },
  { id: 'tags', label: 'Tags', icon: 'tag', C: Tags, section: 'simulate', device: true },
  { id: 'faults', label: 'Faults', enterpriseLabel: 'Outages', icon: 'wrench', C: Faults, section: 'simulate' },
  { id: 'alarms', label: 'Alarms', icon: 'bell', C: Alarms, section: 'simulate', device: true },
  { id: 'scenarios', label: 'Scenarios', icon: 'play', C: Scenarios, section: 'simulate', device: true },
  { id: 'posting', label: 'Production Posting', icon: 'box', C: Postings, section: 'simulate', device: true },
  { id: 'clients', label: 'Clients', icon: 'users', C: Clients, section: 'monitor' },
  { id: 'log', label: 'Protocol Log', enterpriseLabel: 'Request Log', icon: 'list', C: Log, section: 'monitor' },
  { id: 'config', label: 'Config', icon: 'settings', C: Config, section: 'admin' },
  { id: 'help', label: 'Troubleshooting', icon: 'help', C: Troubleshooting, section: 'admin' }
];
const SECTIONS = [['fuuz', 'Fuuz'], ['simulate', 'Simulate'], ['monitor', 'Monitor'], ['admin', 'Administration']];
/* The "All simulators" page: the Fuuz Kōjō dashboard. The app passes its address (SIM_PORTAL_URL); its usual one otherwise.
   Opened over Tailscale (tailscale serve), it is on the same name. */
const portalUrl = meta => location.protocol === 'https:' && location.hostname.endsWith('.ts.net') ? 'https://' + location.hostname + '/' : meta?.portalUrl || 'http://localhost:4880/';

function stored(key, fallback) { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } }
function store(key, v) { try { localStorage.setItem(key, v); } catch { /* blocked */ } }

export default function App() {
  const [mode, setMode] = useState(() => (stored('plant-sims.theme', 'dark') === 'light' ? 'light' : 'dark'));
  const outer = React.useMemo(() => createTheme({ palette: { mode } }), [mode]);
  useEffect(() => { document.documentElement.setAttribute('data-theme', mode); document.documentElement.style.colorScheme = mode; }, [mode]);
  const flip = () => { const t = mode === 'dark' ? 'light' : 'dark'; store('plant-sims.theme', t); setMode(t); };
  return (
    <ThemeProvider theme={outer}>
      <KitTheme mode={mode} variant={VARIANT} density="compact">
        <CssBaseline />
        <ToastProvider position="bottom-right">
          <DialogsProvider><Shell mode={mode} flip={flip} /></DialogsProvider>
        </ToastProvider>
      </KitTheme>
    </ThemeProvider>
  );
}

/* a page that fails to draw leaves the frame and the other pages working */
class PageErrors extends React.Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  render() { return this.state.error ? <Box sx={{ pt: 2 }}><Banner kind="error" title="This page could not be shown">{String(this.state.error.message || this.state.error)}</Banner></Box> : this.props.children; }
}

/* the top bar is Fuuz violet in both themes, as in the Kōjō hub, so its parts use the bar tokens directly */
const BAR = { bg: BRAND.bar, text: BRAND.barInk, muted: BRAND.barMuted };
const barBtn = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 0.75, color: BAR.text, textDecoration: 'none', fontSize: 13, fontWeight: 500,
  px: 1, minWidth: 32, height: 30, borderRadius: '4px', flex: 'none', border: `1px solid ${BRAND.barBorder}`, bgcolor: 'transparent',
  '&:hover': { bgcolor: BRAND.barFill, textDecoration: 'none' }, '&:focus-visible': { outline: `2px solid ${BRAND.barFocus}`, outlineOffset: 2 }
};

/* status dots on the violet bar, readable in both themes (hub .chip .dot) */
const BAR_DOT = { ok: BRAND.dotOn, warning: BRAND.dotMid, error: BRAND.dotBad, offline: BRAND.dotOff, neutral: BRAND.dotOff, info: BRAND.dotInfo };

function LivePulse({ on, label }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, color: BAR.muted, fontSize: 12, whiteSpace: 'nowrap' }}>
      <Box component="span" sx={{
        width: 8, height: 8, borderRadius: '50%', flex: 'none', bgcolor: on ? BRAND.dotOn : BRAND.dotOff,
        animation: on ? 'fz-live 2s infinite' : 'none',
        '@keyframes fz-live': { '0%': { boxShadow: '0 0 0 0 rgba(75,244,134,.5)' }, '70%': { boxShadow: '0 0 0 7px rgba(75,244,134,0)' }, '100%': { boxShadow: '0 0 0 0 rgba(75,244,134,0)' } },
        '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
      }} />
      {label}
    </Box>
  );
}

/* the device's state as bar chips: state, run, power, link, faults, time factor */
function DeviceBadges({ d, ent, deviceFaults }) {
  if (!d) { return null; }
  return (
    <>
      <BrandBadge tone={stateTone(d.state, d)}>{d.state}{d.stateHeld ? ' (held)' : ''}</BrandBadge>
      {!ent && <BrandBadge tone={d.running ? 'ok' : 'err'}>{d.running ? 'Run' : 'Stop'}</BrandBadge>}
      {!d.link?.powered && <BrandBadge tone="err">Power off</BrandBadge>}
      {d.link?.powered && !d.link?.up && <BrandBadge tone="err">Link down</BrandBadge>}
      {deviceFaults.length > 0 && <BrandBadge tone="warn">{deviceFaults.length} {ent ? 'outage' : 'fault'}{deviceFaults.length > 1 ? 's' : ''}</BrandBadge>}
      {!ent && d.timeFactor !== 1 && <BrandBadge tone="info">×{d.timeFactor}</BrandBadge>}
    </>
  );
}

/* phones: the pages as a scrolling tab strip under the bar (the hub's uppercase tab strip, amber underline), instead of a drawer */
function TabStrip({ pages, active, onSelect, badge }) {
  const ref = React.useRef(null);
  useEffect(() => { ref.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'center' }); }, [active]);
  return (
    <Box component="nav" aria-label="Simulator pages" ref={ref} sx={{ display: 'flex', gap: '2px', px: 1, overflowX: 'auto', scrollbarWidth: 'none', '&::-webkit-scrollbar': { display: 'none' } }}>
      {pages.map(p => {
        const on = p.id === active, n = badge(p.id);
        return (
          <Box key={p.id} component="button" type="button" onClick={() => onSelect(p.id)} aria-current={on ? 'page' : undefined}
            sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flex: 'none', px: 1.25, pt: 1, pb: 1.25, border: 0, bgcolor: 'transparent', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 500, textTransform: 'uppercase', letterSpacing: '.04em',
              color: on ? BAR.text : BAR.muted, borderBottom: `2px solid ${on ? BRAND.barAccent : 'transparent'}`, whiteSpace: 'nowrap',
              '&:focus-visible': { outline: `2px solid ${BRAND.barFocus}`, outlineOffset: -2 } }}>
            <Icon name={p.icon} size={15} />{p.label}
            {n && <Box component="span" sx={{ fontSize: 11, px: 0.75, borderRadius: 999, bgcolor: BRAND.barAccent, color: BRAND.onPrimary, fontWeight: 600 }}>{n}</Box>}
          </Box>
        );
      })}
    </Box>
  );
}

function Shell({ mode, flip }) {
  const live = useLive();
  const { state } = live;
  const toast = useToast();
  const fuuz = !!state.meta?.fuuz;
  const ent = isEnterprise(state.meta);
  const pages = PAGES.filter(p => (!p.fuuz || fuuz) && !(ent && p.device)).map(p => (ent ? { ...p, label: p.enterpriseLabel || p.label, icon: p.enterpriseIcon || p.icon } : p));
  const known = id => PAGES.some(p => p.id === id);
  const [tab, setTab] = useState(() => (known(location.hash.slice(1)) ? location.hash.slice(1) : 'view'));
  const narrow = useMediaQuery('(max-width: 900px)');
  const phone = useMediaQuery('(max-width: 600px)');
  const [collapsed, setCollapsed] = useState(() => stored('plant-sims.menu', 'open') === 'collapsed');
  const mainRef = React.useRef(null);

  useEffect(() => { if (location.hash.slice(1) !== tab) { location.hash = tab; } }, [tab]);
  useEffect(() => {
    const on = () => { const h = location.hash.slice(1); if (known(h)) { setTab(h); } };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const page = pages.find(p => p.id === tab) || pages.find(p => p.id === 'view');
  useEffect(() => { if (state.device) { document.title = `${page.label} · ${state.device.name} · ${state.meta?.app?.title || 'Simulator'}`; } }, [state.device?.name, state.meta, page.label]);
  /* a new page starts at its top */
  useEffect(() => { mainRef.current?.scrollTo?.(0, 0); }, [page.id]);

  const notify = useCallback((msg, kind = 'ok') => {
    const text = typeof msg === 'string' ? msg : (msg?.message || String(msg));
    if (kind === 'error') { toast.error(text); } else { toast.success(text); }
  }, [toast]);
  const onError = useCallback(e => notify(e, 'error'), [notify]);
  const setMenu = c => { store('plant-sims.menu', c ? 'collapsed' : 'open'); setCollapsed(c); };
  const go = id => setTab(id);

  const d = state.device;
  const app = state.meta?.app;
  const unacked = state.alarms.active.filter(a => !a.acked).length;
  const deviceFaults = state.faults.active.filter(f => f.target === 'device');
  const badge = id => { const n = id === 'alarms' ? unacked : id === 'faults' ? state.faults.active.length : 0; return n > 0 ? n : undefined; };
  const gw = gatewayLink(state.clients, state.meta);
  const endpoint = state.meta?.endpoints?.[0];
  const Page = page.C;
  const appTitle = (app?.title || 'Equipment simulator').replace(/ simulator$/i, '');

  const sections = SECTIONS.map(([id, title]) => ({ id, title, items: pages.filter(p => p.section === id).map(p => ({ id: p.id, label: p.label, icon: p.icon, badge: badge(p.id) })) })).filter(s => s.items.length);
  const nav = !narrow && (
    <SideNav sections={sections} activeId={page.id} onSelect={go} collapsed={collapsed} onCollapsedChange={setMenu} width={232} aria-label="Simulator"
      header={(
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}>
          <Box sx={{ width: 28, height: 28, borderRadius: '4px', display: 'grid', placeItems: 'center', flex: 'none', bgcolor: NAV.hover, color: BRAND.primary }}><Icon name={ent ? 'building' : 'machine'} size={16} /></Box>
          {!collapsed && (
            <Box sx={{ minWidth: 0 }}>
              <Typography component="div" sx={{ fontSize: 11, fontWeight: 500, letterSpacing: '.08em', textTransform: 'uppercase', color: NAV.muted, lineHeight: 1.5 }} noWrap>{app?.protocol || (ent ? 'System' : 'Device')}</Typography>
              <Typography sx={{ fontFamily: FONTS.body, fontSize: 14, fontWeight: 600, lineHeight: 1.3, color: NAV.ink }} noWrap title={d?.description}>{d?.name || '…'}</Typography>
            </Box>
          )}
        </Box>
      )} />
  );

  const gwChip = (
    <Tooltip title={gw.detail}>
      <Box component="button" type="button" onClick={() => go('clients')} sx={{ ...barBtn, fontFamily: 'inherit', cursor: 'pointer', borderRadius: '14px', px: 1.25, height: 28, border: 0, bgcolor: BRAND.barFill, '&:hover': { bgcolor: BRAND.barFillHover } }} aria-label={(gw.publisher ? 'Broker: ' : 'Fuuz gateway: ') + gw.label}>
        <Box component="span" aria-hidden sx={{ width: 8, height: 8, borderRadius: '50%', flex: 'none', bgcolor: BAR_DOT[gw.tone] || BRAND.dotOff }} />{gw.short}
      </Box>
    </Tooltip>
  );

  return (
    <Box sx={{ height: '100dvh', display: 'flex', flexDirection: 'column', overflow: 'hidden', bgcolor: 'var(--mes-bg-page)' }}>

      {/* top bar: the Kōjō hub's, Fuuz violet with the white wordmark */}
      <Box component="header" sx={{ flex: 'none', bgcolor: BAR.bg, color: BAR.text, boxShadow: '0 1px 3px rgba(0,0,0,.35)', zIndex: 3, fontFamily: FONTS.body }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: phone ? 1.25 : 2, px: phone ? 1.5 : 2.5, py: phone ? 1 : 1.25, minWidth: 0 }}>
          {!narrow && (
            <IconButton size="small" onClick={() => setMenu(!collapsed)} aria-label="Toggle menu" sx={{ color: BAR.muted, borderRadius: '6px', p: 0.5, ml: -0.75, '&:hover': { color: BAR.text, bgcolor: BRAND.barFill } }}><Icon name="menu" size={18} /></IconButton>
          )}
          <Box component="a" href={portalUrl(state.meta)} target="_top" aria-label="Fuuz: all simulators" sx={{ display: 'flex', alignItems: 'center', flex: 'none' }}>
            {phone
              ? <Box component="img" src="fuuz-mark-white.svg" alt="Fuuz" sx={{ height: 22, display: 'block' }} />
              : <Box component="img" src="fuuz-logo-white.svg" alt="Fuuz" sx={{ height: 18, display: 'block' }} />}
          </Box>
          <Box sx={{ width: '1px', height: 24, bgcolor: BRAND.barLine, flex: 'none' }} />
          <Box sx={{ minWidth: 0, flex: '0 1 auto' }}>
            <Typography component="h1" noWrap sx={{ m: 0, fontFamily: FONTS.body, fontWeight: 500, fontSize: phone ? 15 : 18, lineHeight: 1.2, color: BAR.text }}>
              {d?.name || appTitle}
            </Typography>
            <Typography noWrap sx={{ fontSize: phone ? 11 : 12, color: BAR.muted, lineHeight: 1.4 }}>
              {appTitle}{app?.protocol ? ` · ${app.protocol}` : ''}{app?.version && !phone ? ` · v${app.version}` : ''}
            </Typography>
          </Box>
          {!narrow && d && <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap', minWidth: 0 }}><DeviceBadges d={d} ent={ent} deviceFaults={deviceFaults} /></Box>}
          <Box sx={{ flex: 1 }} />
          {!phone && <LivePulse on={state.connected} label={state.connected ? 'Live' : 'Reconnecting…'} />}
          {!narrow && gwChip}
          <Tooltip title="Open Fuuz Kōjō with every simulator">
            <Box component="a" href={portalUrl(state.meta)} target="_top" aria-label="All simulators" sx={barBtn}>
              <Icon name="home" size={15} />{!narrow && 'All simulators'}
            </Box>
          </Tooltip>
          <Tooltip title={mode === 'dark' ? 'Light theme' : 'Dark theme'}>
            <Box component="button" type="button" onClick={flip} aria-label="Toggle theme" sx={{ ...barBtn, fontFamily: 'inherit', px: 0, cursor: 'pointer' }}><Icon name={mode === 'dark' ? 'sun' : 'moon'} size={15} /></Box>
          </Tooltip>
        </Box>
        {narrow && d && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, px: phone ? 1.5 : 2.5, pb: 1, overflowX: 'auto', scrollbarWidth: 'none', '&::-webkit-scrollbar': { display: 'none' } }}>
            {phone && <LivePulse on={state.connected} label="" />}
            <DeviceBadges d={d} ent={ent} deviceFaults={deviceFaults} />
            <Box sx={{ flex: 1 }} />
            {gwChip}
          </Box>
        )}
        {narrow && <TabStrip pages={pages} active={page.id} onSelect={go} badge={badge} />}
      </Box>

      <Box sx={{ flex: 1, minHeight: 0, display: 'flex' }}>
        {/* the side nav is the hub's dark drawer in both themes */}
        {nav && <ThemeProvider theme={navTheme}><Box sx={{ minHeight: 0, display: 'flex', flex: 'none', bgcolor: NAV.bg, ...navVars }}>{nav}</Box></ThemeProvider>}
        <Box component="main" ref={mainRef} sx={{ flex: 1, minWidth: 0, overflow: 'auto', scrollbarGutter: 'stable', px: phone ? 1.25 : narrow ? 2 : 3, pb: 3, pt: 1, bgcolor: 'var(--mes-bg-page)' }}>
          <Box sx={{ maxWidth: 1680, mx: 'auto' }}>
            {!state.meta
              ? <Box sx={{ pt: 2 }}><Banner kind={state.connected ? 'info' : 'warn'}>{state.connected ? 'Loading…' : 'Connecting to the simulator…'}</Banner></Box>
              : <PageErrors key={page.id}><Page {...live} notify={notify} onError={onError} go={go} /></PageErrors>}
          </Box>
        </Box>
      </Box>

      {/* status footer */}
      <Box component="footer" sx={{ flex: 'none', height: 28, display: 'flex', alignItems: 'center', gap: 2, px: 1.5, bgcolor: 'var(--mes-bg-table-header)', color: 'text.secondary', fontSize: 11.5, whiteSpace: 'nowrap', overflow: 'hidden', borderTop: '1px solid var(--mes-divider)', zIndex: 2, '& b': { color: 'text.primary', fontWeight: 500 } }}>
        <span>{d ? <>Uptime <b>{fmtDuration(d.uptimeS)}</b>{ent || phone ? '' : <> · simulated <b>{fmtDuration(d.simTimeS)}</b></>}</> : '—'}</span>
        <Box sx={{ flex: 1 }} />
        {!phone && <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }} title={gw.detail}><StatusDot status={gw.tone} size={8} />{gw.publisher ? 'Broker' : 'Fuuz gateway'}: {gw.label}</Box>}
        {state.meta?.host && !narrow && <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}><Icon name="building" size={13} />{state.meta.host.hostname} <Box component="span" sx={{ fontFamily: FONTS.mono, fontSize: 11 }}>{state.meta.host.addresses?.[0]?.address}</Box></Box>}
        {endpoint && !narrow && <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}><Icon name="link" size={13} />{endpoint.label} <Box component="span" sx={{ fontFamily: FONTS.mono, fontSize: 11 }}>{endpoint.url}</Box></Box>}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}><Icon name="users" size={13} /><b>{state.clients.length}</b> client{state.clients.length === 1 ? '' : 's'}</Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }} title={state.connected ? 'Live connection to the simulator' : 'Reconnecting'}>
          <StatusDot status={state.connected ? 'ok' : 'error'} size={8} />{state.connected ? 'Live' : 'Offline'}
        </Box>
      </Box>
    </Box>
  );
}
