/*
 * A minimal QuestDB REST client: GET /exec?query=<SQL> (JSON: columns + dataset) and POST /write (ILP over HTTP),
 * with HTTP Basic auth when a user is set.
 */

export function questdb({ url = 'http://127.0.0.1:9000', user = '', password = '' } = {}) {
  const base = url.replace(/\/+$/, '');
  const auth = user ? { authorization: 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64') } : {};

  async function exec(sql, { timeoutMs = 120000 } = {}) {
    const r = await fetch(`${base}/exec?query=${encodeURIComponent(sql)}`, { headers: auth, signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { error: text.slice(0, 300) }; }
    if (r.status !== 200 || body.error) {
      const e = new Error(`QuestDB ${r.status}: ${body.error || text.slice(0, 300)} [${sql.slice(0, 200)}]`);
      e.status = r.status; e.body = body;
      throw e;
    }
    return body;
  }

  /* rows as objects */
  async function rows(sql) {
    const b = await exec(sql);
    return b.dataset.map(r => Object.fromEntries(b.columns.map((c, i) => [c.name, r[i]])));
  }

  async function write(lines) {
    if (!lines.length) { return; }
    const r = await fetch(`${base}/write`, { method: 'POST', headers: { ...auth, 'content-type': 'text/plain' }, body: lines.join('\n') + '\n' });
    if (r.status !== 204 && r.status !== 200) {
      const text = await r.text();
      const e = new Error(`QuestDB ILP ${r.status}: ${text.slice(0, 500)}`);
      e.status = r.status;
      throw e;
    }
  }

  async function ping() {
    /* short timeout: a port proxy (Docker Desktop) may accept the connection before QuestDB is listening */
    try { await exec('SELECT 1', { timeoutMs: 2000 }); return true; } catch { return false; }
  }

  return { url: base, exec, rows, write, ping };
}

/* SQL string literal */
export const lit = s => `'${String(s).replace(/'/g, "''")}'`;
