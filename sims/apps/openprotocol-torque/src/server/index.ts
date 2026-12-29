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
 *   a length header that is not the message's length → 0004 (1: invalid data)
 *   anything else                     → 0004 (99: unknown MID); anything before 0001 → 0004 (97: not started)
 *   a known MID in a revision above SUPPORTED_REVISIONS (all 1) → 0004 (97: MID revision unsupported)
 *
 * Tightenings: while the device is Running and the tool enabled, one every CycleTimeS (simulated time, ±20 %).
 * Torque and angle are drawn around their targets; NokRate of them land outside the limits. The result
 * tags (TighteningId, LastTorque, BatchCounter …) are written by the server, then the 0061 goes out.
 * Every core rule from the template holds: power off closes the port, link down drops sockets, injected
 * latency / protocol errors apply, each client is registered and logged.
 */
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { keepAlive, requestQueue, varied } from '@fuuz-sims/sdk';
import type { ClientHandle, Sim } from '@fuuz-sims/sdk';
import { frame, split, parseHeader, ERR, SUPPORTED_REVISIONS, error0004, accept0005, start0002, result0061, opTime } from './openprotocol.ts';
import type { Result0061 } from './openprotocol.ts';
import { decodeBatch, decodePset, settingsOf } from './schemas.ts';

export { SETTINGS_DEFAULTS } from './schemas.ts';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

interface Session { client: ClientHandle; started: boolean; subscribed: boolean; lastRx: number; unacked: number }

export interface TorqueServer {
  readonly port: number;
  tighten(): void;
  close(): Promise<void>;
}

export async function startServer(sim: Sim, { port = 4545, host = '0.0.0.0', idFile }: { port?: number; host?: string; idFile?: string } = {}): Promise<TorqueServer> {
  let server: net.Server | null = null;
  const sessions = new Map<net.Socket, Session>();
  const settings = () => settingsOf(sim.cfg.settings);
  const val = (id: string, d: unknown): unknown => { const v = sim.get(id); return v && v.value !== undefined && v.value !== null ? v.value : d; };
  const num = (id: string, d: number): number => +(val(id, d) as number);
  const set = (id: string, v: unknown) => { try { sim.write(id, v, 'device'); } catch { /* tag removed by the user */ } };
  /* The tightening id identifies a result for traceability, so it never goes back: the last one is kept in idFile, next to
     the configuration. No file, or one that is not a whole number: start from the tag. */
  let lastId = num('TighteningId', 0);
  if (idFile && fs.existsSync(idFile)) { const n = Number(fs.readFileSync(idFile, 'utf8')); if (Number.isSafeInteger(n)) { lastId = Math.max(lastId, n); } }
  set('TighteningId', lastId);
  const nextId = () => {
    lastId = Math.max(lastId, num('TighteningId', 0)) + 1;
    if (idFile) { try { fs.writeFileSync(idFile, String(lastId)); } catch (e) { sim.log.add({ dir: 'error', summary: `tightening id not saved: ${(e as Error).message}` }); } }
    return lastId;
  };
  const name = () => String(sim.cfg.device.identity?.['controllerName'] || sim.cfg.device.name || 'TORQUE');

  const send = (sock: net.Socket, s: Session, msg: string, summary?: string) => {
    if (sock.destroyed) { return; }
    sock.write(msg, 'latin1');
    if (sim.log.on) { sim.log.add({ dir: msg.slice(4, 8) === '0004' ? 'error' : 'out', client: s.client.id, summary: summary || `MID ${msg.slice(4, 8)}`, detail: msg.replace(/\u0000/g, '\\0') }); }
  };

  const handle = async (sock: net.Socket, s: Session, raw: string) => {
    const m = parseHeader(raw);
    s.lastRx = Date.now();
    s.client.request();
    if (sim.log.on) { sim.log.add({ dir: 'in', client: s.client.id, summary: `MID ${m.mid}` + (m.data ? ' ' + m.data.trim().slice(0, 60) : ''), detail: raw }); }
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().up) { return; }
    if (l.error) { s.client.error('injected protocol error'); send(sock, s, error0004(+m.mid, ERR.INVALID_DATA), 'injected error'); return; }
    const mid = +m.mid;
    if (m.length !== raw.length) { send(sock, s, error0004(mid, ERR.INVALID_DATA), `length ${m.length} in the header, ${raw.length} received`); return; }
    if (mid === 9999) { send(sock, s, frame(9999), 'keep alive'); return; }
    const supported = SUPPORTED_REVISIONS[mid];
    const revUnsupported = supported !== undefined && m.rev > supported;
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
        const d = decodePset(m.data);
        if (!d.ok) { send(sock, s, error0004(18, ERR.PSET_UNKNOWN)); return; }
        set('Pset', d.value); set('PsetChangedAt', opTime()); set('BatchCounter', 0); send(sock, s, accept0005(18), 'pset ' + d.value); return;
      }
      case 19: {
        const d = decodeBatch(m.data);
        if (!d.ok) { send(sock, s, error0004(19, ERR.INVALID_DATA)); return; }
        if (d.value.pset >= 1) { set('Pset', d.value.pset); }
        set('BatchSize', d.value.size); set('BatchCounter', 0); send(sock, s, accept0005(19), 'batch size ' + d.value.size); return;
      }
      case 42: set('ToolEnabled', false); send(sock, s, accept0005(42), 'tool disabled'); return;
      case 43: set('ToolEnabled', true); send(sock, s, accept0005(43), 'tool enabled'); return;
      default: send(sock, s, error0004(mid, ERR.UNKNOWN_MID), 'unknown MID ' + m.mid);
    }
  };

  const rng = sim.rng.fork('tightening');
  /* one tightening: draw the result, write the result tags, push 0061 to every subscriber */
  const tighten = () => {
    const tMin = num('TorqueMin', 18), tMax = num('TorqueMax', 22), tTgt = num('TorqueTarget', 20), sd = num('TorqueSigma', 0.4);
    const aMin = num('AngleMin', 30), aMax = num('AngleMax', 90), aTgt = num('AngleTarget', 60);
    let torque = tTgt + rng.normal() * sd, angle = aTgt + rng.normal() * (aMax - aMin) / 8;
    if (rng.next() < num('NokRate', 0.03)) {
      const pick = rng.next();
      if (pick < 0.4) { torque = tMin - 0.5 - rng.next() * 2; angle = aMax + 5 + rng.next() * 20; }   /* stripped / soft joint */
      else if (pick < 0.8) { torque = tMax + 0.3 + rng.next() * 2; angle = aMin - 3 - rng.next() * 10; } /* cross-thread / hard joint */
      else { angle = aMax + 2 + rng.next() * 15; }                                                       /* angle out */
    }
    torque = Math.round(torque * 100) / 100; angle = Math.max(0, Math.round(angle));
    const tSt = torque < tMin ? 0 : torque > tMax ? 2 : 1, aSt = angle < aMin ? 0 : angle > aMax ? 2 : 1;
    const ok = tSt === 1 && aSt === 1;
    const size = num('BatchSize', 10);
    let counter = num('BatchCounter', 0);
    if (size > 0 && counter >= size) { counter = 0; }       /* a new batch starts with the next tightening */
    if (ok) { counter++; }
    const batchStatus = size === 0 ? 2 : counter >= size ? 1 : 0;
    const id = nextId();
    const r: Result0061 = {
      cellId: settings().cellId, channelId: settings().channelId, controllerName: name(), vin: String(val('VIN', '')), jobId: num('JobId', 1), pset: num('Pset', 1),
      batchSize: size, batchCounter: counter, tighteningStatus: ok ? 1 : 0, torqueStatus: tSt, angleStatus: aSt,
      torqueMin: tMin, torqueMax: tMax, torqueTarget: tTgt, torque, angleMin: aMin, angleMax: aMax, angleTarget: aTgt, angle,
      timestamp: opTime(), psetChangedAt: String(val('PsetChangedAt', opTime(sim.startedAt))), batchStatus, tighteningId: id
    };
    set('TighteningId', id); set('LastTorque', torque); set('LastAngle', angle); set('BatchCounter', counter);
    set('TighteningStatus', ok ? 'OK' : 'NOK'); set('TorqueStatus', ['Low', 'OK', 'High'][tSt]); set('AngleStatus', ['Low', 'OK', 'High'][aSt]);
    set('BatchStatus', ['NOK', 'OK', 'Not used'][batchStatus]); set('LastResultAt', r.timestamp);
    set(ok ? 'OkCount' : 'NokCount', num(ok ? 'OkCount' : 'NokCount', 0) + 1);
    const msg = result0061(r);
    for (const [sock, s] of sessions) {
      if (s.started && s.subscribed) { s.unacked++; send(sock, s, msg, `0061 tightening ${id}: ${ok ? 'OK' : 'NOK'} ${torque} Nm ${angle}°`); }
    }
  };

  /* the tool: tighten every CycleTimeS of simulated time while Running, enabled and powered */
  let nextAt: number | null = null, last = 0;
  /* a person holds the tool: every cycle differs, and about one in 30 waits a cycle or two for the next part */
  const gapS = (cycle: number) => {
    const k = sim.irregularity();
    if (!k) { return cycle * (0.8 + rng.next() * 0.4); }
    return varied(rng, cycle, k, 0.22) + (rng.chance(0.03 * k) ? rng.exp(2 * cycle) : 0);
  };
  const tick = sim.every(200, () => {
    const d = sim.deviceView(), passed = d.simTimeS - last;
    last = d.simTimeS;
    const can = d.running && d.state === 'Running' && d.link?.powered !== false && val('ToolEnabled', true) !== false;
    if (!can) { nextAt = null; return; }
    const cycle = Math.max(0.5, num('CycleTimeS', 8));
    /* more than 5 s of real time in one tick: the computer slept, and the tool made nothing meanwhile */
    if (nextAt === null || passed > 5 * Math.max(1, sim.cfg.device.timeFactor)) { nextAt = d.simTimeS + gapS(cycle); return; }
    /* under time acceleration several rundowns fall into one tick */
    while (d.simTimeS >= nextAt) { nextAt += gapS(cycle); tighten(); }
  });
  /* keep-alive supervision, as the controller does it */
  const watchdog = setInterval(() => {
    const limit = settings().keepAliveTimeoutS * 1000;
    for (const [sock, s] of sessions) { if (limit > 0 && Date.now() - s.lastRx > limit) { if (sim.log.on) { sim.log.add({ dir: 'info', client: s.client.id, summary: `no message for ${settings().keepAliveTimeoutS} s: closing` }); } sock.destroy(); } }
  }, 1000);

  const onConnection = (sock: net.Socket) => {
    const l = sim.link();
    if (!l.accept || sessions.size >= settings().maxClients) { sock.destroy(); return; }
    const client = sim.clients.add({ protocol: 'Open Protocol', remote: `${sock.remoteAddress}:${sock.remotePort}`, info: { started: false, lastTightening: '—' }, kick: () => sock.destroy() });
    const s: Session = { client, started: false, subscribed: false, lastRx: Date.now(), unacked: 0 };
    sessions.set(sock, s);
    keepAlive(sock);
    let buf = '';
    const push = requestQueue(sock, e => client.error(e.message));
    sock.setEncoding('latin1');
    sock.on('data', (d: string) => {
      buf += d;
      const { messages, rest } = split(buf);
      buf = rest.length > 65536 ? '' : rest;
      for (const msg of messages) { push(() => handle(sock, s, msg)); }
    });
    const done = () => { if (sessions.delete(sock)) { client.close(); } };
    sock.on('close', done);
    sock.on('error', done);
  };

  const listen = () => new Promise<void>((res, rej) => {
    const srv = net.createServer(onConnection);
    server = srv;
    srv.once('error', e => { server = null; rej(e); });
    srv.listen(port, host, () => { port = (srv.address() as AddressInfo).port; res(); });
  });
  const close = () => new Promise<void>(res => {
    for (const s of sessions.keys()) { s.destroy(); }
    if (!server) { res(); return; }
    const s = server; server = null;
    s.close(() => res());
  });
  const applyLink = async () => {
    const l = sim.link();
    if (!l.powered) { if (server) { await close(); sim.log.add({ dir: 'info', summary: 'power off: port closed' }); } return; }
    if (!server) { await listen(); sim.log.add({ dir: 'info', summary: 'power on: listening on ' + port }); }
    if (!l.up) { for (const s of sessions.keys()) { s.destroy(); } }
  };
  /* link changes one at a time; a port taken while the power was off is tried again until it is free */
  let linkWork = Promise.resolve();
  let retry: NodeJS.Timeout | undefined;
  const onLink = () => {
    clearTimeout(retry);
    linkWork = linkWork.then(applyLink).catch((e: unknown) => {
      sim.log.add({ dir: 'error', summary: `cannot listen on ${port}: ${(e as Error).message}; trying again` });
      clearTimeout(retry);
      retry = setTimeout(onLink, 2000);
    });
  };
  sim.on('link', onLink);

  if (sim.link().powered) { await listen(); }
  console.log(`[${sim.app.id}] Open Protocol on tcp://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  return {
    get port() { return port; },
    tighten,
    close: async () => { tick.stop(); clearInterval(watchdog); sim.off('link', onLink); clearTimeout(retry); await linkWork; clearTimeout(retry); await close(); }
  };
}
