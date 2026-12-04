/*
 * Store-and-forward backlog of the Fuuz gateway, read from its own queue.
 *
 * With store and forward on, the gateway writes every value of the subscription to
 * <data dir>/subscriptionCache.db (SQLite, table SubscriptionCache: id, subscription_id, occuredAt, data)
 * and deletes the row once Fuuz has it. So the row count is the backlog, and sqlite_sequence holds how many
 * values were ever queued: queued - backlog = sent.
 *
 * netctl mounts the gateway's data volume (GATEWAY_DATA_DIR) and only reads it. The file is opened per read,
 * so netctl never holds a lock the gateway could wait on.
 */
import fs from 'node:fs';
import path from 'node:path';

export const QUEUE_FILE = 'subscriptionCache.db';

let sqlite = null;
async function openDb(file) {
  sqlite ??= await import('node:sqlite');
  return new sqlite.DatabaseSync(file, { readOnly: true });
}

function parseValue(text) {
  try { const j = JSON.parse(text); return j && typeof j === 'object' && 'value' in j ? { value: j.value, nodeId: j.nodeId ?? null } : { value: j, nodeId: null }; }
  catch { return { value: text, nodeId: null }; }
}

/* One snapshot of the queue: { available, backlog, queued, sent, oldest, newest, subscriptions[], recent[] }. */
export async function readQueue(file, { recent = 12, open = openDb } = {}) {
  if (!fs.existsSync(file)) { return { available: false, file, reason: 'no queue file yet (no store-and-forward subscription has run on this gateway)' }; }
  let db;
  try {
    db = await open(file);
    const subs = db.prepare(`SELECT subscription_id AS id, COUNT(*) AS count, MIN(occuredAt) AS oldest, MAX(occuredAt) AS newest
                              FROM SubscriptionCache GROUP BY subscription_id ORDER BY count DESC`).all();
    const seq = db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'SubscriptionCache'`).get();
    const rows = db.prepare(`SELECT id, subscription_id AS subscriptionId, occuredAt AS occurredAt, data
                              FROM SubscriptionCache ORDER BY id DESC LIMIT ?`).all(recent);
    const backlog = subs.reduce((a, s) => a + Number(s.count), 0);
    const queued = seq ? Number(seq.seq) : backlog;
    return {
      available: true, file, backlog, queued, sent: Math.max(0, queued - backlog),
      oldest: subs.reduce((a, s) => (!a || s.oldest < a ? s.oldest : a), null),
      newest: subs.reduce((a, s) => (!a || s.newest > a ? s.newest : a), null),
      subscriptions: subs.map(s => ({ id: s.id, count: Number(s.count), oldest: s.oldest, newest: s.newest })),
      recent: rows.map(r => ({ id: Number(r.id), subscriptionId: r.subscriptionId, occurredAt: r.occurredAt, ...parseValue(r.data) }))
    };
  } catch (e) {
    return { available: false, file, reason: e.message };
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

/*
 * Samples the queue every `everyMs` and keeps `keep` samples, so the UI can draw the backlog filling during a cut
 * and draining after it. Rates are per second over the last `rateWindow` samples. `lastDrain` sums up the last
 * backlog that built up and emptied again: its peak, how long it built and how long it took to drain.
 */
export function createBufferMonitor({
  dir = process.env.GATEWAY_DATA_DIR || '', everyMs = 2000, keep = 900, rateWindow = 5,
  read = readQueue, now = () => Date.now()
} = {}) {
  const file = dir ? path.join(dir, QUEUE_FILE) : null;
  const history = [];
  let last = null;
  let timer = null;
  /* A backlog episode: from the first sample above `settled` to the sample that is back at or below it. */
  const settled = 2;
  let episode = null;
  let lastDrain = null;

  function track(t, q) {
    if (q.backlog > settled) {
      if (!episode) { episode = { startedAt: t, peak: q.backlog, peakAt: t, sentAtPeak: q.sent }; }
      if (q.backlog >= episode.peak) { Object.assign(episode, { peak: q.backlog, peakAt: t, sentAtPeak: q.sent }); }
    } else if (episode) {
      lastDrain = {
        peak: episode.peak, values: q.sent - episode.sentAtPeak,
        bufferedSec: (episode.peakAt - episode.startedAt) / 1000, drainSec: (t - episode.peakAt) / 1000,
        at: new Date(t).toISOString()
      };
      episode = null;
    }
  }

  async function sample() {
    if (!file) { last = { available: false, reason: 'GATEWAY_DATA_DIR is not set: mount the gateway data volume to see its store-and-forward queue' }; return last; }
    const q = await read(file);
    const t = now();
    if (q.available) {
      history.push({ t, backlog: q.backlog, queued: q.queued, sent: q.sent });
      track(t, q);
      if (history.length > keep) { history.splice(0, history.length - keep); }
    }
    last = { ...q, sampledAt: new Date(t).toISOString() };
    return last;
  }

  function rates() {
    const h = history.slice(-rateWindow);
    if (h.length < 2) { return { inPerSec: null, outPerSec: null }; }
    const a = h[0], b = h.at(-1), s = (b.t - a.t) / 1000;
    if (s <= 0) { return { inPerSec: null, outPerSec: null }; }
    return { inPerSec: Math.max(0, (b.queued - a.queued) / s), outPerSec: Math.max(0, (b.sent - a.sent) / s) };
  }

  function snapshot() {
    const base = last || { available: false, reason: 'not sampled yet' };
    const oldestAgeSec = base.available && base.oldest ? Math.max(0, (now() - Date.parse(base.oldest)) / 1000) : null;
    return { ...base, oldestAgeSec, ...rates(), settled: base.available ? base.backlog <= settled : null, lastDrain, history:history.map(x => ({ t: new Date(x.t).toISOString(), backlog: x.backlog })) };
  }

  function start() {
    if (timer || !file) { return; }
    sample().catch(() => {});
    timer = setInterval(() => { sample().catch(() => {}); }, everyMs);
    timer.unref?.();
  }
  function stop() { clearInterval(timer); timer = null; }

  return { sample, snapshot, start, stop, file };
}
