/*
 * cloud-keys.mjs: the API keys a Fuuz tenant's cloud connector uses to call simulators through the
 * Kojo cloud tunnel, issued and checked here.
 *
 * A key is kojo_<install id>_<43 characters: 256 random bits, base64url>. Kojo keeps only its SHA-256,
 * in <home>/cloud/keys.json (mode 0600, like the tenant API keys), shows the key once when it is
 * issued, and never logs it. Each key has a label (the tenant), a scope (simulators, read or
 * read-write), an expiry (90 days by default), and its use (last use, request count).
 * Rotation issues the new key first and keeps the old one working until the overlap ends.
 *
 * Also here: user-only secret files (the tunnel's connector token) and this install's identity
 * (an id and an Ed25519 key pair for the Fuuz tunnel service, phase 2). binary/ has no OS keychain
 * helper, so these follow the 0600 file pattern of fuuz.mjs keyStore.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const KEY_RE = /^kojo_([a-z0-9]{8})_([A-Za-z0-9_-]{43})$/;
export const DEFAULT_DAYS = 90;
export const DEFAULT_OVERLAP_HOURS = 24;
const DAY = 86400000;

/* write a file only this user can read, atomically */
export function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows: the user's own profile folder */ }
}

/* one secret in a user-only file: has / get / set ('' removes it); never returned to the page */
export function secretFile(file) {
  return {
    file,
    has: () => { try { return fs.statSync(file).size > 0; } catch { return false; } },
    get: () => { try { return fs.readFileSync(file, 'utf8').trim() || null; } catch { return null; } },
    set(v) {
      const s = String(v || '').trim();
      if (!s) { fs.rmSync(file, { force: true }); return; }
      if (/\s/.test(s) || s.length > 8192) { throw Object.assign(new Error('that does not look like a token'), { status: 400 }); }
      writePrivate(file, s);
    }
  };
}

/* this install: { installId, publicKey } (the private key stays in the file) */
export function installIdentity(dir) {
  const f = path.join(dir, 'install.json');
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (/^[a-z0-9]{8}$/.test(j.installId) && j.publicKey) { return { installId: j.installId, publicKey: j.publicKey, file: f }; }
  } catch { /* first start */ }
  const installId = crypto.randomBytes(5).toString('hex').slice(0, 8);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  writePrivate(f, JSON.stringify({ installId, created: new Date().toISOString(), publicKey: pub, privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) }, null, 2));
  return { installId, publicKey: pub, file: f };
}

const sha256 = s => crypto.createHash('sha256').update(s, 'utf8').digest();
const ZERO = Buffer.alloc(32);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

/* what the page and the API may see of a key: never the hash */
const publicKey = r => ({ id: r.id, label: r.label, hint: r.hint, sims: r.sims, access: r.access, created: r.created, expires: r.expires,
  revoked: r.revoked || null, retireAt: r.retireAt || null, rotatedFrom: r.rotatedFrom || null, rotatedTo: r.rotatedTo || null,
  lastUsed: r.lastUsed || null, requests: r.requests || 0 });

/*
 * the key store. now() is injectable for the expiry tests. flushMs: how often use counts are saved.
 */
export function keyStore(dir, { installId, now = () => Date.now(), flushMs = 10000 } = {}) {
  const file = path.join(dir, 'keys.json');
  let recs = null, dirty = false, timer = null;
  const load = () => {
    if (recs) { return recs; }
    try { recs = JSON.parse(fs.readFileSync(file, 'utf8')).keys || []; } catch { recs = []; }
    return recs;
  };
  const save = () => { dirty = false; clearTimeout(timer); timer = null; writePrivate(file, JSON.stringify({ keys: load() }, null, 2)); };
  const later = () => { dirty = true; if (!timer) { timer = setTimeout(save, flushMs); timer.unref?.(); } };
  const iso = t => new Date(t).toISOString();

  function make({ label, sims, access = 'read', days = DEFAULT_DAYS, rotatedFrom = null }) {
    const l = String(label || '').trim().slice(0, 80);
    if (!l) { throw bad('a key needs a label: the tenant that uses it'); }
    if (!Array.isArray(sims) || !sims.length || sims.some(s => typeof s !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,80}$/.test(s))) { throw bad('a key needs the simulators it may call'); }
    if (!['read', 'read-write'].includes(access)) { throw bad('access is read or read-write'); }
    const d = Number(days);
    if (!(d >= 1 && d <= 365)) { throw bad('the expiry is 1 to 365 days'); }
    const secret = crypto.randomBytes(32).toString('base64url');
    const key = 'kojo_' + installId + '_' + secret;
    const t = now();
    const rec = { id: 'k_' + crypto.randomBytes(4).toString('hex'), label: l, hint: 'kojo_' + installId + '_' + secret.slice(0, 4) + '…', hash: sha256(key).toString('hex'),
      sims: [...new Set(sims)], access, created: iso(t), expires: iso(t + d * DAY), revoked: null, retireAt: null, rotatedFrom, rotatedTo: null, lastUsed: null, requests: 0 };
    return { key, rec };
  }

  return {
    file,
    list: () => load().map(publicKey),
    get: id => { const r = load().find(x => x.id === id); return r ? publicKey(r) : null; },
    /* { key (shown once), record } */
    issue(opts) {
      const { key, rec } = make(opts);
      load().push(rec); save();
      return { key, record: publicKey(rec) };
    },
    revoke(id) {
      const r = load().find(x => x.id === id);
      if (!r) { throw bad('no key ' + id, 404); }
      if (!r.revoked) { r.revoked = iso(now()); save(); }
      return publicKey(r);
    },
    /* a new key with the same label and scope; the old one works until the overlap ends */
    rotate(id, { overlapHours = DEFAULT_OVERLAP_HOURS, days = DEFAULT_DAYS } = {}) {
      const old = load().find(x => x.id === id);
      if (!old) { throw bad('no key ' + id, 404); }
      if (old.revoked) { throw bad('that key is revoked: issue a new one', 409); }
      const h = Number(overlapHours);
      if (!(h >= 0 && h <= 24 * 30)) { throw bad('the overlap is 0 to 720 hours'); }
      const { key, rec } = make({ label: old.label, sims: old.sims, access: old.access, days, rotatedFrom: old.id });
      load().push(rec);
      old.rotatedTo = rec.id;
      const end = now() + h * 3600000;
      old.retireAt = iso(Math.min(end, Date.parse(old.expires)));
      save();
      return { key, record: publicKey(rec), old: publicKey(old) };
    },
    /* drop keys revoked, expired or retired more than olderThanDays ago */
    prune({ olderThanDays = 30 } = {}) {
      const cut = now() - olderThanDays * DAY;
      const before = load().length;
      recs = load().filter(r => !((r.revoked && Date.parse(r.revoked) < cut) || Date.parse(r.expires) < cut || (r.retireAt && Date.parse(r.retireAt) < cut)));
      if (recs.length !== before) { save(); }
      return before - recs.length;
    },
    /*
     * the check for every request: { ok, reason, key } where key is the public record. The hash of
     * the presented key is compared with every stored hash in constant time, with no early exit, and
     * a malformed key is hashed and compared too, so the time does not say which part failed.
     */
    validate(presented) {
      const s = typeof presented === 'string' ? presented : '';
      const m = KEY_RE.exec(s);
      const h = sha256(s);
      let found = null;
      for (const r of load()) {
        const stored = /^[0-9a-f]{64}$/.test(r.hash || '') ? Buffer.from(r.hash, 'hex') : ZERO;
        if (crypto.timingSafeEqual(h, stored) && m) { found = r; }
      }
      if (!m) { return { ok: false, reason: 'malformed' }; }
      if (m[1] !== installId) { return { ok: false, reason: 'another install' }; }
      if (!found) { return { ok: false, reason: 'unknown key' }; }
      const t = now();
      if (found.revoked) { return { ok: false, reason: 'revoked', key: publicKey(found) }; }
      if (t >= Date.parse(found.expires)) { return { ok: false, reason: 'expired', key: publicKey(found) }; }
      if (found.retireAt && t >= Date.parse(found.retireAt)) { return { ok: false, reason: 'retired (rotated)', key: publicKey(found) }; }
      return { ok: true, key: publicKey(found) };
    },
    /* a request made with this key: last use and count, saved now and then */
    touch(id) {
      const r = load().find(x => x.id === id);
      if (r) { r.lastUsed = iso(now()); r.requests = (r.requests || 0) + 1; later(); }
    },
    flush() { if (dirty) { save(); } },
    close() { if (dirty) { save(); } clearTimeout(timer); timer = null; }
  };
}

/* the Authorization header's bearer value, or null */
export function bearer(h) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(h || ''));
  return m ? m[1] : null;
}
