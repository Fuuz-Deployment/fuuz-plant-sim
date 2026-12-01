/*
 * The torque controller's Open Protocol server (TCP 4545): the controller side of the published spec, the
 * subset an MES / gateway integration uses.
 *
 *   0001 Communication start          → 0002 start ack (cell, channel, controller name) | 0004 (96: already connected)
 *   0003 Communication stop           → 0005
 *   0060 Last tightening subscribe    → 0005 | 0004 (9: subscription exists)
 *   0061 Last tightening result data  → pushed to every subscribed client after each tightening (rev 1)
 *   0062 Last tightening ack          ← from the client after each 0061 (no reply)
 *   0063 Last tightening unsubscribe  → 0005 | 0004 (10: no subscription)
 *   0018 Select parameter set (pset)  → 0005        0019 Set batch size (pset + size) → 0005
 *   0042 Disable tool / 0043 Enable   → 0005
 *   9999 Keep alive                   → 9999 (echo). With no message for keepAliveTimeoutS (15 s), the controller closes the socket.
 *   anything else                     → 0004 (99: unknown MID); anything before 0001 → 0004 (97: not started)
 *   a known MID in a revision above SUPPORTED_REVISIONS (all 1) → 0004 (97: MID revision unsupported)
 *
 * Tightenings: while the device is Running and the tool enabled, one every CycleTimeS (simulated time, ±20 %).
 * Torque and angle are drawn around their targets; NokRate of them land outside the limits. The result
 * tags (TighteningId, LastTorque, BatchCounter …) are written by the server, then the 0061 goes out.
 * Every core rule from the template holds: power off closes the port, link down drops sockets, injected
 * latency / protocol errors apply, each client is registered and logged.
 */
import net from 'node:net';
import { frame, split, parseHeader, ERR, SUPPORTED_REVISIONS, error0004, accept0005, start0002, result0061, opTime } from './openprotocol.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
export const SETTINGS_DEFAULTS = { keepAliveTimeoutS: 15, maxClients: 4, cellId: 1, channelId: 1 };

export async function startServer(sim, { port = +(process.env.PROTOCOL_PORT || 4545), host = '0.0.0.0' } = {}) {
  let server = null;
  const sessions = new Map();   /* socket -> { client, started, subscribed, lastRx, unacked } */
  const settings = () => ({ ...SETTINGS_DEFAULTS, ...(sim.cfg.settings || {}) });
  const val = (id, d) => { const v = sim.get(id); return v && v.value !== undefined && v.value !== null ? v.value : d; };
  const set = (id, v) => { try { sim.write(id, v, 'device'); } catch { /* tag removed by the user */ } };
  const name = () => String(sim.cfg.device.identity?.controllerName || sim.cfg.device.name || 'TORQUE');

  const send = (sock, s, msg, summary) => {
    if (sock.destroyed) { return; }
    sock.write(msg, 'latin1');
    if (sim.log.on) { sim.log.add({ dir: msg.slice(4, 8) === '0004' ? 'error' : 'out', client: s.client.id, summary: summary || `MID ${msg.slice(4, 8)}`, detail: msg.replace(/\u0000/g, '\\0') }); }
  };

  const handle = async (sock, s, raw) => {
    const m = parseHeader(raw);
    s.lastRx = Date.now();
    s.client.request();
    if (sim.log.on) { sim.log.add({ dir: 'in', client: s.client.id, summary: `MID ${m.mid}` + (m.data ? ' ' + m.data.trim().slice(0, 60) : ''), detail: raw }); }
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().up) { return; }
    if (l.error) { s.client.error('injected protocol error'); send(sock, s, error0004(+m.mid, ERR.INVALID_DATA), 'injected error'); return; }
    const mid = +m.mid;
    if (mid === 9999) { send(sock, s, frame(9999), 'keep alive'); return; }
    const revUnsupported = SUPPORTED_REVISIONS[mid] !== undefined && m.rev > SUPPORTED_REVISIONS[mid];
    if (mid === 1 && revUnsupported) { send(sock, s, error0004(1, ERR.REVISION_UNSUPPORTED), `MID 0001 revision ${m.rev} unsupported`); return; }
    if (mid === 1) {
      if (s.started) { send(sock, s, error0004(1, ERR.CLIENT_ALREADY_CONNECTED), 'already started'); return; }
      s.started = true; s.client.update({ info: { started: true } });
      const st = settings();
      send(sock, s, start0002({ cellId: st.cellId, channelId: st.channelId, controllerName: name() }), 'communication start ack');
      return;
    }
    if (!s.started) { send(sock, s, error0004(mid, ERR.NOT_STARTED), 'not started'); return; }
    if (revUnsupported && mid !== 62) { send(sock, s, error0004(mid, ERR.REVISION_UNSUPPORTED), `MID ${m.mid} revision ${m.rev} unsupported`); return; }
    switch (mid) {
      case 3: s.started = false; s.subscribed = false; send(sock, s, accept0005(3), 'stop'); return;
      case 60:
        if (s.subscribed) { send(sock, s, error0004(60, ERR.SUBSCRIPTION_EXISTS)); return; }
        s.subscribed = true; s.client.update({ info: { lastTightening: 'subscribed' } }); send(sock, s, accept0005(60), 'subscribed to last tightening'); return;
      case 62: s.unacked = Math.max(0, s.unacked - 1); return;
      case 63:
        if (!s.subscribed) { send(sock, s, error0004(63, ERR.SUBSCRIPTION_MISSING)); return; }
        s.subscribed = false; s.client.update({ info: { lastTightening: '—' } }); send(sock, s, accept0005(63)); return;
      case 18: {
        const pset = +m.data.slice(0, 3);
        if (!(pset >= 1 && pset <= 999)) { send(sock, s, error0004(18, ERR.PSET_UNKNOWN)); return; }
        set('Pset', pset); set('PsetChangedAt', opTime()); set('BatchCounter', 0); send(sock, s, accept0005(18), 'pset ' + pset); return;
      }
      case 19: {
        const pset = +m.data.slice(0, 3), size = +m.data.slice(3).trim();
        if (!(size >= 0)) { send(sock, s, error0004(19, ERR.INVALID_DATA)); return; }
        if (pset >= 1) { set('Pset', pset); }
        set('BatchSize', size); set('BatchCounter', 0); send(sock, s, accept0005(19), 'batch size ' + size); return;
      }
      case 42: set('ToolEnabled', false); send(sock, s, accept0005(42), 'tool disabled'); return;
      case 43: set('ToolEnabled', true); send(sock, s, accept0005(43), 'tool enabled'); return;
      default: send(sock, s, error0004(mid, ERR.UNKNOWN_MID), 'unknown MID ' + m.mid);
    }
  };

  /* one tightening: draw the result, write the result tags, push 0061 to every subscriber */
  const tighten = () => {
    const tMin = +val('TorqueMin', 18), tMax = +val('TorqueMax', 22), tTgt = +val('TorqueTarget', 20), sd = +val('TorqueSigma', 0.4);
    const aMin = +val('AngleMin', 30), aMax = +val('AngleMax', 90), aTgt = +val('AngleTarget', 60);
    const gauss = () => { let u = 0, v = 0; while (!u) { u = Math.random(); } while (!v) { v = Math.random(); } return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
    let torque = tTgt + gauss() * sd, angle = aTgt + gauss() * (aMax - aMin) / 8;
    if (Math.random() < +val('NokRate', 0.03)) {
      const pick = Math.random();
      if (pick < 0.4) { torque = tMin - 0.5 - Math.random() * 2; angle = aMax + 5 + Math.random() * 20; }   /* stripped / soft joint */
      else if (pick < 0.8) { torque = tMax + 0.3 + Math.random() * 2; angle = aMin - 3 - Math.random() * 10; } /* cross-thread / hard joint */
      else { angle = aMax + 2 + Math.random() * 15; }                                                       /* angle out */
    }
    torque = Math.round(torque * 100) / 100; angle = Math.max(0, Math.round(angle));
    const tSt = torque < tMin ? 0 : torque > tMax ? 2 : 1, aSt = angle < aMin ? 0 : angle > aMax ? 2 : 1;
    const ok = tSt === 1 && aSt === 1;
    const size = +val('BatchSize', 10);
    let counter = +val('BatchCounter', 0);
    if (size > 0 && counter >= size) { counter = 0; }       /* a new batch starts with the next tightening */
    if (ok) { counter++; }
    const batchStatus = size === 0 ? 2 : counter >= size ? 1 : 0;
    const id = +val('TighteningId', 0) + 1;
    const r = {
      cellId: settings().cellId, channelId: settings().channelId, controllerName: name(), vin: val('VIN', ''), jobId: +val('JobId', 1), pset: +val('Pset', 1),
      batchSize: size, batchCounter: counter, tighteningStatus: ok ? 1 : 0, torqueStatus: tSt, angleStatus: aSt,
      torqueMin: tMin, torqueMax: tMax, torqueTarget: tTgt, torque, angleMin: aMin, angleMax: aMax, angleTarget: aTgt, angle,
      timestamp: opTime(), psetChangedAt: val('PsetChangedAt', opTime(sim.startedAt)), batchStatus, tighteningId: id
    };
    set('TighteningId', id); set('LastTorque', torque); set('LastAngle', angle); set('BatchCounter', counter);
    set('TighteningStatus', ok ? 'OK' : 'NOK'); set('TorqueStatus', ['Low', 'OK', 'High'][tSt]); set('AngleStatus', ['Low', 'OK', 'High'][aSt]);
    set('BatchStatus', ['NOK', 'OK', 'Not used'][batchStatus]); set('LastResultAt', r.timestamp);
    set(ok ? 'OkCount' : 'NokCount', +val(ok ? 'OkCount' : 'NokCount', 0) + 1);
    const msg = result0061(r);
    for (const [sock, s] of sessions) {
      if (s.started && s.subscribed) { s.unacked++; send(sock, s, msg, `0061 tightening ${id}: ${ok ? 'OK' : 'NOK'} ${torque} Nm ${angle}°`); }
    }
  };

  /* the tool: tighten every CycleTimeS of simulated time while Running, enabled and powered */
  let nextAt = null;
  const tick = setInterval(() => {
    const d = sim.deviceView();
    const can = d.running && d.state === 'Running' && d.link?.powered !== false && val('ToolEnabled', true) !== false;
    if (!can) { nextAt = null; return; }
    const cycle = Math.max(0.5, +val('CycleTimeS', 8));
    if (nextAt === null) { nextAt = d.simTimeS + cycle * (0.8 + Math.random() * 0.4); return; }
    if (d.simTimeS >= nextAt) { nextAt = d.simTimeS + cycle * (0.8 + Math.random() * 0.4); tighten(); }
  }, 200);
  /* keep-alive supervision, as the controller does it */
  const watchdog = setInterval(() => {
    const limit = settings().keepAliveTimeoutS * 1000;
    for (const [sock, s] of sessions) { if (limit > 0 && Date.now() - s.lastRx > limit) { if (sim.log.on) { sim.log.add({ dir: 'info', client: s.client.id, summary: `no message for ${settings().keepAliveTimeoutS} s: closing` }); } sock.destroy(); } }
  }, 1000);

  const onConnection = sock => {
    const l = sim.link();
    if (!l.accept || sessions.size >= settings().maxClients) { sock.destroy(); return; }
    const client = sim.clients.add({ protocol: 'Open Protocol', remote: `${sock.remoteAddress}:${sock.remotePort}`, info: { started: false, lastTightening: '—' }, kick: () => sock.destroy() });
    const s = { client, started: false, subscribed: false, lastRx: Date.now(), unacked: 0 };
    sessions.set(sock, s);
    let buf = '';
    let chain = Promise.resolve();
    sock.setEncoding('latin1');
    sock.on('data', d => {
      buf += d;
      const { messages, rest } = split(buf);
      buf = rest.length > 65536 ? '' : rest;
      for (const msg of messages) { chain = chain.then(() => handle(sock, s, msg)).catch(e => client.error(e.message)); }
    });
    const done = () => { if (sessions.delete(sock)) { client.close(); } };
    sock.on('close', done);
    sock.on('error', done);
  };

  const listen = () => new Promise((res, rej) => {
    server = net.createServer(onConnection);
    server.once('error', rej);
    server.listen(port, host, () => { port = server.address().port; res(); });
  });
  const close = () => new Promise(res => {
    for (const s of sessions.keys()) { s.destroy(); }
    if (!server) { return res(); }
    const s = server; server = null;
    s.close(() => res());
  });
  const onLink = async l => {
    if (!l.powered) { await close(); sim.log.add({ dir: 'info', summary: 'power off: port closed' }); return; }
    if (!server) { await listen(); sim.log.add({ dir: 'info', summary: 'power on: listening on ' + port }); }
    if (!l.up) { for (const s of sessions.keys()) { s.destroy(); } }
  };
  sim.on('link', onLink);

  if (sim.link().powered) { await listen(); }
  console.log(`[${sim.app.id}] Open Protocol on tcp://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  return {
    get port() { return port; },
    tighten,
    close: async () => { clearInterval(tick); clearInterval(watchdog); sim.off('link', onLink); await close(); }
  };
}
