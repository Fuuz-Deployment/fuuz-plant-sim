/* netctl's page (GET /ui): the WAN switch and the gateway's store-and-forward backlog, live. No build step, no deps. */
export const UI_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>netctl · WAN and store and forward</title>
<style>
  :root { --bg:#0f141a; --panel:#161d26; --line:#263241; --text:#e6edf3; --dim:#8b98a8; --up:#2ea043; --down:#da3633; --acc:#2f81f7; --warn:#d29922; }
  * { box-sizing:border-box } body { margin:0; font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text) }
  header { display:flex; align-items:center; gap:14px; padding:12px 20px; background:#1f6feb; color:#fff }
  header h1 { font-size:20px; margin:0; font-weight:600 } header .sub { opacity:.85; font-size:13px }
  .pill { padding:3px 12px; border-radius:999px; font-weight:600; font-size:13px } .pill.up { background:var(--up) } .pill.down { background:var(--down) }
  main { padding:18px 20px; display:grid; gap:16px; grid-template-columns: 1fr 1fr; max-width:1400px }
  section { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:14px 16px }
  section.wide { grid-column: 1 / -1 } h2 { font-size:15px; margin:0 0 4px } .note { color:var(--dim); font-size:12.5px; margin:0 0 12px }
  .row { display:flex; gap:10px; align-items:center; flex-wrap:wrap }
  button { font:inherit; font-weight:600; border:0; border-radius:6px; padding:8px 16px; cursor:pointer; color:#fff }
  button.cut { background:var(--down) } button.restore { background:var(--up) } button:disabled { opacity:.4; cursor:default }
  .kpis { display:grid; grid-template-columns:repeat(5,1fr); gap:10px }
  .kpi { background:#0f141a; border:1px solid var(--line); border-radius:6px; padding:10px 12px }
  .kpi b { display:block; font-size:26px; font-variant-numeric:tabular-nums } .kpi span { color:var(--dim); font-size:12px }
  .kpi.hot b { color:var(--warn) } .drain { color:var(--up); font-weight:600 }
  table { width:100%; border-collapse:collapse; font-size:13px } th, td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line) }
  th { color:var(--dim); font-weight:500 } td.num { font-variant-numeric:tabular-nums } code { font-family:ui-monospace,Consolas,monospace; font-size:12.5px }
  svg { width:100%; height:150px; display:block } .state { font-size:13px; color:var(--dim) } .err { color:var(--down) }
</style></head>
<body>
<header><h1>netctl</h1><span class="sub">Gateway WAN and store and forward</span><span id="pill" class="pill">…</span></header>
<main>
  <section>
    <h2>WAN link</h2>
    <p class="note">Cutting drops every packet the gateway sends to the internet. The plant network keeps working, so the gateway keeps reading.</p>
    <div class="row">
      <button class="cut" id="cut">Cut the uplink</button>
      <button class="restore" id="restore">Restore</button>
      <span class="state" id="wanState"></span>
    </div>
  </section>
  <section>
    <h2>Store-and-forward queue</h2>
    <p class="note">Values the gateway has collected but Fuuz has not received yet, read from the gateway's own queue (<code id="file"></code>).</p>
    <div class="state" id="bufState"></div>
  </section>
  <section class="wide">
    <div class="kpis">
      <div class="kpi" id="kBacklog"><b>–</b><span>Buffered, not sent</span></div>
      <div class="kpi"><b id="kAge">–</b><span>Oldest unsent</span></div>
      <div class="kpi"><b id="kIn">–</b><span>Collected / s</span></div>
      <div class="kpi"><b id="kOut">–</b><span>Sent to Fuuz / s</span></div>
      <div class="kpi"><b id="kSent">–</b><span>Sent / queued (total)</span></div>
    </div>
  </section>
  <section class="wide">
    <h2>Backlog over time</h2>
    <p class="note">It climbs while the link is cut and drains when it comes back. <b id="drain" class="drain"></b></p>
    <svg id="chart" viewBox="0 0 1000 180" preserveAspectRatio="none"></svg>
  </section>
  <section>
    <h2>By subscription</h2>
    <table><thead><tr><th>Subscription</th><th>Buffered</th><th>Oldest</th><th>Newest</th></tr></thead><tbody id="subs"></tbody></table>
  </section>
  <section>
    <h2>Newest buffered values</h2>
    <table><thead><tr><th>#</th><th>Collected at</th><th>Value</th></tr></thead><tbody id="recent"></tbody></table>
  </section>
</main>
<script>
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' })[c]);
const t = s => s ? new Date(s).toLocaleTimeString() : '–';
const age = s => s == null ? '–' : s < 120 ? Math.round(s) + ' s' : s < 5400 ? Math.round(s / 60) + ' min' : (s / 3600).toFixed(1) + ' h';
const rate = r => r == null ? '–' : r.toFixed(1);
async function post(body) {
  await fetch('wan', { method:'POST', headers:{ 'content-type':'application/json' }, body: JSON.stringify(body) });
  tick();
}
$('cut').onclick = () => post({ state:'down', mode:'drop', autoRestoreSec: 900 });
$('restore').onclick = () => post({ state:'up' });
function chart(h) {
  const svg = $('chart');
  if (!h.length) { svg.innerHTML = ''; return; }
  const max = Math.max(10, ...h.map(p => p.backlog)), n = h.length;
  const x = i => n < 2 ? 1000 : i * 1000 / (n - 1), y = v => 170 - v * 160 / max;
  const pts = h.map((p, i) => x(i).toFixed(1) + ',' + y(p.backlog).toFixed(1)).join(' ');
  svg.innerHTML = '<polyline points="0,170 ' + pts + ' 1000,170" fill="rgba(210,153,34,.18)" stroke="none"/>' +
    '<polyline points="' + pts + '" fill="none" stroke="#d29922" stroke-width="2.5" vector-effect="non-scaling-stroke"/>' +
    '<text x="6" y="16" fill="#8b98a8" font-size="13">' + max + '</text><text x="6" y="166" fill="#8b98a8" font-size="13">0</text>';
}
async function tick() {
  try {
    const [w, b] = await Promise.all([fetch('wan').then(r => r.json()), fetch('buffer').then(r => r.json())]);
    const down = w.state === 'down';
    $('pill').textContent = down ? 'WAN CUT' : 'WAN UP'; $('pill').className = 'pill ' + (down ? 'down' : 'up');
    $('cut').disabled = down; $('restore').disabled = !down;
    $('wanState').textContent = (down ? 'Cut (' + w.mode + ') since ' : 'Up since ') + t(w.since) + (w.autoRestoreAt ? ' · auto-restore at ' + t(w.autoRestoreAt) : '');
    $('file').textContent = b.file || 'not mounted';
    if (!b.available) { $('bufState').innerHTML = '<span class="err">' + esc(b.reason) + '</span>'; return; }
    $('bufState').textContent = 'Sampled ' + t(b.sampledAt) + (down ? ' · buffering' : b.settled ? ' · caught up' : ' · draining');
    $('kBacklog').querySelector('b').textContent = b.backlog; $('kBacklog').className = 'kpi' + (b.backlog > 5 ? ' hot' : '');
    $('kAge').textContent = b.backlog ? age(b.oldestAgeSec) : '–';
    $('kIn').textContent = rate(b.inPerSec); $('kOut').textContent = rate(b.outPerSec);
    $('kSent').textContent = b.sent + ' / ' + b.queued;
    $('subs').innerHTML = b.subscriptions.map(s => '<tr><td><code>' + esc(s.id) + '</code></td><td class="num">' + s.count + '</td><td>' + t(s.oldest) + '</td><td>' + t(s.newest) + '</td></tr>').join('') || '<tr><td colspan="4" class="state">Empty</td></tr>';
    $('recent').innerHTML = b.recent.slice(0, 6).map(r => '<tr><td class="num">' + r.id + '</td><td>' + t(r.occurredAt) + '</td><td><code>' + esc(typeof r.value === 'object' ? JSON.stringify(r.value) : r.value) + '</code></td></tr>').join('') || '<tr><td colspan="3" class="state">Empty</td></tr>';
    const d = b.lastDrain;
    $('drain').textContent = d ? 'Last drain: ' + d.peak + ' values buffered over ' + age(d.bufferedSec) + ', sent in ' + age(d.drainSec) + ' (at ' + t(d.at) + ').' : '';
    chart(b.history || []);
  } catch (e) { $('bufState').innerHTML = '<span class="err">' + esc(e.message) + '</span>'; }
}
tick(); setInterval(tick, 1000);
</script>
</body></html>`;
