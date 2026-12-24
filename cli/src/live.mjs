/*
 * live.mjs — commands that drive a running sim through its control API (contracts/control-api.md).
 * Default base URL http://localhost:4851; --api or PLANT_SIM_API overrides it.
 */
import { EXIT, CliError, usageError } from './errors.mjs';
import { SENSOR_FAULTS } from './author.mjs';

async function call(ctx, method, route, body) {
  let res;
  try {
    res = await ctx.fetch(ctx.api + route, {
      method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000)
    });
  } catch (e) {
    throw new CliError('UNREACHABLE', EXIT.UNREACHABLE, 'sim not reachable at ' + ctx.api + ' (' + (e.cause?.code || e.message) + '). Is it running? ' + (ctx.hint || '(docker compose up -d in docker/, or --api <url>)'));
  }
  const raw = await res.text();
  let data = raw;
  try { data = raw ? JSON.parse(raw) : null; } catch { /* CSV and other text */ }
  if (!res.ok) {
    throw new CliError(res.status === 404 ? 'NOT_FOUND' : res.status === 409 ? 'CONFLICT' : 'API', EXIT.API,
      (data && data.error) || ('HTTP ' + res.status + ' from ' + method + ' ' + route), { status: res.status, method, route });
  }
  return data;
}

const num = (v, name, lo = -Infinity, hi = Infinity) => {
  if (v === undefined) { return undefined; }
  const n = String(v).trim() === '' ? NaN : Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) { throw usageError(name + ' must be a number' + (Number.isFinite(lo) ? ' from ' + lo + ' to ' + hi : '') + ': ' + v); }
  return n;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function status(ctx) {
  const health = await call(ctx, 'GET', '/health');
  const state = health.plant ? await call(ctx, 'GET', '/state') : null;
  const machines = (state?.machines || []).map(m => ({
    code: m.code, state: m.state, reason: m.reason ?? null, speed: m.speed, activeFailures: (m.activeFailures || []).map(f => f.id + '@' + Math.round((f.p || 0) * 100) + '%'),
    alarms: (m.alarms || []).map(a => a.code), sensorFaults: (m.sensorFaults || []).length
  }));
  const data = { ...health, machines };
  const text = [
    'sim ' + ctx.api + '  ' + (health.plant ? health.plant.type + ' ' + health.plant.size + ' seed ' + health.plant.seed : 'no plant applied') +
      '  sim time ' + health.simTime + '  x' + health.timeFactor + (health.paused ? ' PAUSED' : ''),
    'OPC UA ' + (health.opcuaEndpoint || '-'),
    ...machines.map(m => '  ' + m.code.padEnd(22) + String(m.state).padEnd(12) + (m.reason || '').padEnd(16) + (m.activeFailures.join(', ')))
  ].join('\n');
  return { data, text };
}

export async function start(ctx) {
  const type = ctx.args[0];
  if (!type) { throw usageError('start <plantType> [--size M] [--seed n] [--time-factor x]'); }
  const body = { type, size: (ctx.opts.size || 'M').toUpperCase() };
  if (ctx.opts.seed !== undefined) { body.seed = num(ctx.opts.seed, '--seed'); if (!Number.isInteger(body.seed)) { throw usageError('--seed must be a whole number: ' + ctx.opts.seed); } }
  if (ctx.opts['time-factor'] !== undefined) { body.timeFactor = num(ctx.opts['time-factor'], '--time-factor', 0.1, 600); }
  const applied = await call(ctx, 'POST', '/plant', body);
  if (ctx.opts['no-wait']) { return { data: { applied, ready: null }, text: 'applying ' + type + ' ' + body.size }; }
  /* the swap is async (202): wait for /health to report the new plant */
  const until = Date.now() + 30000;
  let health;
  while (Date.now() < until) {
    health = await call(ctx, 'GET', '/health');
    if (health.plant && health.plant.type === type && health.plant.size === body.size && (body.seed === undefined || health.plant.seed === body.seed)) {
      return { data: { applied, ready: true, health }, text: 'running ' + type + ' ' + body.size + ' seed ' + health.plant.seed + ' (' + applied.counts?.tags + ' tags) at ' + health.opcuaEndpoint };
    }
    await sleep(ctx.pollMs ?? 500);
  }
  throw new CliError('TIMEOUT', EXIT.API, 'the sim accepted ' + type + ' but did not report it running within 30 s', { applied, health });
}

const setParams = async (ctx, body, text) => { const data = await call(ctx, 'POST', '/params', body); return { data, text: text(data) }; };
export async function speed(ctx) {
  const f = num(ctx.args[0], 'factor', 0.1, 600);
  if (f === undefined) { throw usageError('speed <factor 0.1-600>'); }
  return setParams(ctx, { timeFactor: f }, d => 'time factor x' + d.timeFactor);
}
export async function pause(ctx) { return setParams(ctx, { paused: true }, () => 'paused'); }
export async function resume(ctx) { return setParams(ctx, { paused: false }, d => 'running at x' + d.timeFactor); }

export async function machine(ctx) {
  const code = ctx.args[0];
  if (!code) { throw usageError('machine <code>'); }
  const data = await call(ctx, 'GET', '/machines/' + encodeURIComponent(code));
  const text = [
    data.code + '  ' + data.state + (data.reason ? ' (' + data.reason + ')' : '') + '  speed ' + data.speed + ' ' + (data.speedUnit || ''),
    ...(data.activeFailures || []).map(f => '  failure ' + f.id + ' p=' + (f.p ?? 0).toFixed(2) + ' ' + (f.phase || '')),
    ...(data.signals || []).map(s => '  ' + String(s.name).padEnd(28) + String(s.value ?? '').padEnd(14) + (s.unit || '').padEnd(8) + s.qualityName)
  ].join('\n');
  return { data, text };
}

export async function inject(ctx) {
  const [machineCode, failureMode] = ctx.args;
  if (!machineCode || !failureMode) { throw usageError('inject <machine> <failureMode> [--start-p 0..1] [--pf-hours h] [--hold]'); }
  const body = { machine: machineCode, failureMode, startP: num(ctx.opts['start-p'], '--start-p', 0, 1) ?? 0, hold: !!ctx.opts.hold };
  if (ctx.opts['pf-hours'] !== undefined) { body.pfHours = num(ctx.opts['pf-hours'], '--pf-hours', 0); }
  const data = await call(ctx, 'POST', '/scenarios/inject', body);
  return { data: { ...body, ...data }, text: 'injected ' + failureMode + ' on ' + machineCode + ' (truth ' + data.truthId + ')' };
}

export async function clear(ctx) {
  const [machineCode, failureMode] = ctx.args;
  if (!machineCode) { throw usageError('clear <machine> [failureMode]'); }
  const data = await call(ctx, 'POST', '/scenarios/clear', { machine: machineCode, ...(failureMode ? { failureMode } : {}) });
  return { data, text: 'cleared ' + JSON.stringify(data.cleared) };
}

export async function sensorFault(ctx) {
  const { path: tagPath, machine: machineCode, fault } = ctx.opts;
  if (!fault || !(fault === 'NONE' || SENSOR_FAULTS.includes(fault))) { throw usageError('--fault must be one of ' + SENSOR_FAULTS.join(', ') + ', or NONE to clear it'); }
  if (!tagPath === !machineCode) { throw usageError('give exactly one of --path <tag path> or --machine <code>'); }
  const body = { fault, ...(tagPath ? { path: tagPath } : { machine: machineCode }) };
  if (ctx.opts['hold-sec'] !== undefined) { body.holdSec = num(ctx.opts['hold-sec'], '--hold-sec', 1); }
  const data = await call(ctx, 'POST', '/sensor-fault', body);
  return { data, text: fault + ' on ' + (data.paths || []).length + ' tag(s)' };
}

export async function events(ctx) {
  const q = new URLSearchParams();
  if (ctx.opts.machine) { q.set('machine', ctx.opts.machine); }
  if (ctx.opts['since-seq'] !== undefined) { q.set('sinceSeq', String(num(ctx.opts['since-seq'], '--since-seq', 0))); }
  q.set('limit', String(num(ctx.opts.limit, '--limit', 1, 2000) ?? 50));
  const data = await call(ctx, 'GET', '/events?' + q);
  const rows = Array.isArray(data) ? data : (data?.records || []);
  return { data, text: rows.map(e => { const { id, seq, kind, occurredAt, workUnit, ...rest } = e; return [seq, occurredAt, workUnit, kind, JSON.stringify(rest)].join('  '); }).join('\n') || '(no events)' };
}

export async function tags(ctx) {
  const q = new URLSearchParams({ format: ctx.opts.format === 'csv' ? 'csv' : 'json' });
  if (ctx.opts.subscription) { q.set('subscription', ctx.opts.subscription); }
  const data = await call(ctx, 'GET', '/tags?' + q);
  if (typeof data === 'string') { return { data, text: data.trimEnd() }; }
  return { data, text: (data || []).map(t => t.nodeId + '  ' + t.dataType + '  ' + (t.unit || '')).join('\n') };
}
