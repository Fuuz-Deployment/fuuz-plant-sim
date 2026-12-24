/*
 * amr-history.js: the page of the Missions tab. It makes no API calls: two hidden fields of the screen feed it.
 *   simsHistory   { at, waiting, rows, events } from the flow simsAmrMissionHistory: on load, then once a minute
 *   simsMission   one changed mission, as it is saved (the screen's Data Changes node)
 */
(function () {
  'use strict';
  var K = window.FzKit, esc = K.esc, P = null, PDOC = null;
  try { P = window.parent; PDOC = P.document; } catch (e) { P = null; }
  var mode = String(window.__THEME__ || '').toLowerCase();
  if (mode !== 'light' && mode !== 'dark') { try { mode = String(JSON.parse(P.localStorage.getItem('settings') || '{}').ThemeMode || '').toLowerCase(); } catch (e) { mode = ''; } }
  document.documentElement.setAttribute('data-theme', mode === 'dark' ? 'dark' : 'light');

  var COLS = ['id', 'number', 'status', 'missionType', 'priority', 'robot', 'route', 'load', 'source', 'result', 'requestedRobot'];
  var TIMES = ['dueAt', 'requestedAt', 'neededAt', 'sentAt', 'receivedAt', 'acknowledgedAt', 'startedAt', 'inProcessAt', 'completedAt'];
  var OVER = { COMPLETED: 1, FAILED: 1, CANCELLED: 1, REJECTED: 1 };
  var TONE = { WAITING: 'neutral', SENT: 'info', RECEIVED: 'info', ACKNOWLEDGED: 'info', STARTED: 'setup', IN_PROCESS: 'setup', COMPLETED: 'ok', FAILED: 'error', CANCELLED: 'neutral', REJECTED: 'error' };
  /* a stage of the bar: from one time to the next one that is known */
  var STAGES = [['wait', 'Waiting in Fuuz', 'requestedAt', '--st-wait'], ['accept', 'Sent, not yet moving', 'sentAt', '--st-accept'], ['drive', 'Driving there', 'startedAt', '--st-drive'], ['work', 'Loading, moving, unloading', 'inProcessAt', '--st-work']];
  var LIFE = [['requestedAt', 'Created in Fuuz'], ['neededAt', 'Robot asked for a mission'], ['sentAt', 'Fuuz sent it to the robot'], ['receivedAt', 'Received by the fleet manager'], ['acknowledgedAt', 'Accepted by the robot'], ['startedAt', 'Started driving'], ['inProcessAt', 'In process']];

  var M = {}, events = {}, waitingTotal = 0, loaded = false, loadedAt = 0, openId = null, skew = 0;
  var F = { span: 3600000, status: 'started', robot: '' };
  var root = document.getElementById('root');

  function median(l) { l.sort(function (a, b) { return a - b; }); return l.length ? l[Math.floor(l.length / 2)] : null; }
  function dur(ms) {
    if (ms == null) { return '—'; }
    if (ms < 1000) { return Math.round(ms) + ' ms'; }
    if (ms < 59950) { return (ms / 1000).toFixed(1) + ' s'; }
    var s = Math.round(ms / 1000), min = Math.round(s / 60);
    return s < 3600 ? Math.floor(s / 60) + ' min ' + s % 60 + ' s' : Math.floor(min / 60) + ' h ' + min % 60 + ' min';
  }
  function two(n) { return (n < 10 ? '0' : '') + n; }
  function clock(t, frac) { var d = new Date(t); return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds()) + (frac ? '.' + ('00' + d.getMilliseconds()).slice(-3) : ''); }
  function now() { return Date.now() + skew; }
  function list() { return Object.keys(M).map(function (k) { return M[k]; }); }

  function fromRow(r) {
    var m = {}; COLS.forEach(function (c, i) { m[c] = r[i]; }); TIMES.forEach(function (c, i) { m[c] = r[COLS.length + i]; });
    return m;
  }
  function fromRecord(o) {
    var m = {}; COLS.forEach(function (c) { m[c] = o[c] == null ? '' : o[c]; }); TIMES.forEach(function (c) { m[c] = o[c] ? Date.parse(o[c]) : 0; });
    if (!m.route) { m.route = [o.fromStation, o.toStation].filter(Boolean).join(' → '); }
    return m;
  }
  function onHistory(h) {
    M = {}; events = {};
    skew = h.at - Date.now(); if (Math.abs(skew) < 2000) { skew = 0; }
    waitingTotal = h.waiting; loadedAt = h.at; flows(h.flows || []);
    h.rows.forEach(function (x) { var m = fromRow(x.r); M[m.id] = m; });
    h.events.forEach(function (x) { var e = x.e; (events[e[0]] = events[e[0]] || []).push({ phase: e[1], at: e[2], robot: e[3] }); });
    loaded = true; draw();
  }
  function onMission(o) {
    if (!o || !o.id) { return; }
    var m = fromRecord(o), was = M[m.id];
    /* the counts are as of loadedAt and cover more missions than the page has rows for */
    var waited = was ? was.status === 'WAITING' : m.requestedAt <= loadedAt && (m.status === 'WAITING' || (m.sentAt || m.completedAt) > loadedAt);
    if (waited && m.status !== 'WAITING') { waitingTotal = Math.max(0, waitingTotal - 1); }
    if (!waited && m.status === 'WAITING') { waitingTotal++; }
    if (o.phase && m.status !== 'WAITING' && (!was || was.phase !== o.phase)) { m.phase = o.phase; }
    M[m.id] = m; draw();
  }

  root.innerHTML = '<div class="fz-hdr"><div><div class="fz-page-title">Missions</div><div class="fz-supporting" id="sub">Loading…</div></div></div>'
    + '<div class="fz-grid" id="kpis" style="--fz-min:170px;margin-top:16px"></div>'
    + '<details class="fz-card flows" id="flows" hidden><summary></summary><div class="two"></div></details>'
    + '<div class="bar"><label>Period <select id="span"><option value="900000">15 minutes</option><option value="3600000" selected>1 hour</option><option value="14400000">4 hours</option><option value="86400000">24 hours</option><option value="604800000">7 days</option></select></label>'
    + '<label>Show <select id="status"><option value="started">Sent to a robot</option><option value="running">Running now</option><option value="COMPLETED">Completed</option><option value="bad">Failed, cancelled, rejected</option><option value="WAITING">Waiting</option></select></label>'
    + '<label>Robot <select id="robot"><option value="">All</option></select></label><span class="sp"></span>'
    + STAGES.map(function (s) { return '<span class="key"><i style="background:var(' + s[3] + ')' + (s[0] === 'wait' ? ';height:2px;vertical-align:middle' : '') + '"></i>' + s[1] + '</span>'; }).join('') + '</div>'
    + '<div class="fz-card tl" id="tl"></div><div class="tip" id="tip" role="tooltip" hidden></div>';
  function $(id) { return document.getElementById(id); }
  $('span').onchange = function () { F.span = +this.value; draw(); };
  $('status').onchange = function () { F.status = this.value; draw(); };
  $('robot').onchange = function () { F.robot = this.value; draw(); };

  $('flows').addEventListener('toggle', function () { fit(); });

  /* the time of every node of the two flows, as Fuuz measured it */
  var FLOW = { simsAmrMissionNeed: 'A robot asks for a mission', simsAmrMissionAck: 'A step is recorded and acknowledged' };
  function flows(l) {
    var box = $('flows'), some = l.filter(function (f) { return f.nodes.length; });
    box.hidden = !some.length;
    if (!some.length) { return; }
    var most = Math.max.apply(null, some.map(function (f) { return Math.max.apply(null, f.nodes.map(function (n) { return n.median; })); })) || 1;
    box.querySelector('summary').textContent = 'Time in Fuuz, node by node (latest runs)';
    box.querySelector('.two').innerHTML = some.map(function (f) {
      return '<div><div class="fz-kpi-label">' + esc(FLOW[f.id] || f.id) + '</div><div class="fz-caption">Flow ' + esc(f.id) + '</div><table class="fz-table"><thead><tr><th>Node</th><th class="num">Runs</th><th class="num">Median</th><th class="num" title="Nine out of ten runs were faster">90 %</th><th style="width:30%"></th></tr></thead><tbody>'
        + f.nodes.map(function (n) { return '<tr><td>' + esc(n.name) + '</td><td class="num">' + n.runs + '</td><td class="num">' + dur(n.median) + '</td><td class="num">' + dur(n.p90) + '</td><td><i class="mag" style="width:' + (100 * n.median / most) + '%"></i></td></tr>'; }).join('') + '</tbody></table></div>';
    }).join('') + '<div class="more"><a href="/system/orchestration/dataFlowMetricsDashboard" target="_blank" rel="noopener">Open the Data Flow Metrics Dashboard of Fuuz</a> and choose one of these flows.</div>';
  }
  function kpis() {
    var from = now() - F.span, l = list(), run = 0, done = [], bad = 0, ask = [];
    l.forEach(function (m) {
      if (m.status !== 'WAITING' && !OVER[m.status]) { run++; }
      if (m.completedAt >= from && m.status === 'COMPLETED') { done.push(m.completedAt - (m.sentAt || m.requestedAt)); }
      if (m.completedAt >= from && (m.status === 'FAILED' || m.status === 'REJECTED')) { bad++; }
      if (m.neededAt >= from && m.receivedAt >= m.neededAt) { ask.push(m.receivedAt - m.neededAt); }
    });
    var tile = function (label, v, foot) { return '<div class="fz-card fz-kpi"><div class="fz-kpi-label">' + label + '</div><div class="fz-kpi-value"><span class="v fz-kpi-sm">' + v + '</span></div><div class="fz-kpi-foot"><span class="fz-caption">' + foot + '</span></div></div>'; };
    var p = $('span').options[$('span').selectedIndex].text;
    $('kpis').innerHTML = tile('Waiting in Fuuz', waitingTotal, 'for a robot to ask') + tile('Running now', run, 'sent and not finished') + tile('Completed', done.length, 'last ' + p) + tile('Failed or rejected', bad, 'last ' + p)
      + tile('Robot asks → has mission', dur(median(ask)), 'median, last ' + p) + tile('Sent → completed', dur(median(done)), 'median, last ' + p);
  }
  function shown() {
    var from = now() - F.span;
    return list().filter(function (m) {
      if (F.robot && m.robot !== F.robot) { return false; }
      if (F.status === 'WAITING') { return m.status === 'WAITING'; }
      if (m.status === 'WAITING') { return false; }
      if (F.status === 'started' && !m.sentAt) { return false; }   /* cancelled while it waited */
      if (F.status === 'running') { return !OVER[m.status]; }
      if (F.status === 'COMPLETED' && m.status !== 'COMPLETED') { return false; }
      if (F.status === 'bad' && (!OVER[m.status] || m.status === 'COMPLETED')) { return false; }
      return (m.completedAt || now()) >= from;
    }).sort(function (a, b) { return F.status === 'WAITING' ? (a.requestedAt + a.priority * 1800000) - (b.requestedAt + b.priority * 1800000) : (b.sentAt || b.completedAt) - (a.sentAt || a.completedAt); });
  }
  function stages(m) {
    var end = m.completedAt || now(), at = STAGES.map(function (s) { return m[s[2]]; }), out = [];
    STAGES.forEach(function (s, i) {
      if (!at[i]) { return; }
      var to = end; for (var j = i + 1; j < at.length; j++) { if (at[j]) { to = at[j]; break; } }
      if (to >= at[i]) { out.push({ key: s[0], name: s[1], color: s[3], from: at[i], to: to }); }
    });
    return out;
  }
  /* the columns: what took how long; a stage that is still running counts up */
  var TIMED = [['To robot', 'The robot asked, until the fleet manager had the mission', 'neededAt', ['receivedAt']], ['Driving', 'Driving to the first station', 'startedAt', ['inProcessAt', 'completedAt']], ['Working', 'Loading, moving, unloading', 'inProcessAt', ['completedAt']]];
  function took(m, c) {
    var end = c[3].map(function (k) { return m[k]; }).filter(Boolean)[0] || (OVER[m.status] || c[2] === 'neededAt' ? 0 : now());
    return m[c[2]] && end >= m[c[2]] ? dur(end - m[c[2]]) : '—';
  }
  var STEPS = [60000, 300000, 900000, 1800000, 3600000, 14400000, 43200000, 86400000];
  function ticks(a, b) {
    var step = STEPS.filter(function (s) { return (b - a) / s <= 7; })[0] || 86400000, off = new Date(a).getTimezoneOffset() * 60000, out = [];
    for (var t = Math.ceil((a - off) / step) * step + off; t < b; t += step) { out.push(t); }
    return { at: out, label: function (t) { var d = new Date(t); return step >= 43200000 ? (d.getMonth() + 1) + '/' + d.getDate() + ' ' + two(d.getHours()) + ':00' : two(d.getHours()) + ':' + two(d.getMinutes()); } };
  }
  function detail(m) {
    var steps = LIFE.filter(function (l) { return m[l[0]]; }).map(function (l) { return { at: m[l[0]], text: l[1] }; });
    (events[m.id] || []).forEach(function (e) { if (['TO_DESTINATION', 'UNLOADING'].indexOf(e.phase) >= 0) { steps.push({ at: e.at, text: e.phase === 'UNLOADING' ? 'Unloading' : 'Driving to the destination' }); } });
    if (m.completedAt) { steps.push({ at: m.completedAt, text: K.humanize(m.status) }); }
    steps.sort(function (a, b) { return a.at - b.at; });
    var rows = steps.map(function (s, i) { return '<tr><td>' + esc(s.text) + '</td><td class="num">' + clock(s.at, true) + '</td><td class="num">' + (i ? '+' + dur(s.at - steps[i - 1].at) : '') + '</td></tr>'; }).join('');
    return '<div class="fz-supporting" style="margin-bottom:8px">' + [m.load && 'Load: ' + m.load, 'For: ' + (m.requestedRobot === 'ANY' ? 'any robot' : m.requestedRobot), m.source && 'From: ' + m.source, m.dueAt && 'Due: ' + clock(m.dueAt) + (m.completedAt > m.dueAt ? ' (late)' : ''), m.result && 'Result: ' + m.result].filter(Boolean).map(esc).join(' · ') + '</div>'
      + '<table class="fz-table"><thead><tr><th>Step</th><th class="num">Time</th><th class="num">After</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }
  var rowsShown = [];
  function draw() {
    if (!loaded) { return; }
    kpis();
    var robots = {}; list().forEach(function (m) { if (m.robot) { robots[m.robot] = 1; } });
    var opts = '<option value="">All</option>' + Object.keys(robots).sort().map(function (r) { return '<option' + (r === F.robot ? ' selected' : '') + '>' + esc(r) + '</option>'; }).join('');
    if ($('robot').innerHTML !== opts && document.activeElement !== $('robot')) { $('robot').innerHTML = opts; }
    var all = shown(), l = all.slice(0, 60), b = now(), a = b - F.span, x = function (t) { return 100 * (Math.max(a, Math.min(b, t)) - a) / (b - a); }, tk = ticks(a, b);
    rowsShown = l;
    $('sub').textContent = (all.length > l.length ? 'newest ' + l.length + ' of ' + all.length + ' shown' : l.length + ' shown') + ' · open a mission to see the time of every step';
    var grid = tk.at.map(function (t) { return '<i class="grid" style="left:' + x(t) + '%"></i>'; }).join('');
    var body = l.map(function (m, i) {
      var bars = m.status === 'WAITING' ? '' : stages(m).filter(function (s) { return s.to >= a; }).map(function (s) {
        var lf = x(s.from), w = x(s.to) - lf;
        return '<span class="seg ' + s.key + '" style="left:' + lf + '%;width:max(' + (s.key === 'wait' ? '0px' : '3px') + ',calc(' + w + '% - 2px));background:var(' + s.color + ')"></span>';
      }).join('');
      var isOpen = m.id === openId;
      return '<tr tabindex="0" data-i="' + i + '" aria-expanded="' + isOpen + '"><td><i class="arrow" aria-hidden="true"></i>' + esc(m.number) + '</td><td>' + esc(K.humanize(m.missionType)) + '</td><td title="' + esc(m.route) + '">' + (esc(m.route) || '—') + '</td><td>' + (esc(m.robot) || '—') + '</td><td>' + K.pill(K.humanize(m.status), { tone: TONE[m.status] || 'neutral', size: 'sm', dot: true }) + '</td><td class="plot">' + grid + bars + '</td>' + TIMED.map(function (c) { return '<td class="num">' + took(m, c) + '</td>'; }).join('') + '<td class="num">' + (m.sentAt ? dur((m.completedAt || b) - m.sentAt) : dur(b - m.requestedAt)) + '</td></tr>'
        + (isOpen ? '<tr class="detail"><td colspan="10">' + detail(m) + '</td></tr>' : '');
    }).join('');
    var focused = document.activeElement && document.activeElement.getAttribute('data-i');
    $('tl').innerHTML = '<table class="fz-table"><colgroup><col style="width:108px"><col style="width:104px"><col style="width:170px"><col style="width:84px"><col style="width:132px"><col><col style="width:104px"><col style="width:104px"><col style="width:104px"><col style="width:104px"></colgroup><thead><tr><th>Mission</th><th>Type</th><th>Route</th><th>Robot</th><th>Status</th><th class="plot">'
      + tk.at.map(function (t) { return '<span class="tick" style="left:' + x(t) + '%">' + tk.label(t) + '</span>'; }).join('') + '</th>' + TIMED.map(function (c) { return '<th class="num" title="' + c[1] + '">' + c[0] + '</th>'; }).join('') + '<th class="num">' + (F.status === 'WAITING' ? 'Waiting' : 'Total') + '</th></tr></thead><tbody>' + (body || '<tr><td colspan="10"><div class="fz-empty">No missions to show here. Add sample missions above, or send one from the Dashboard tab.</div></td></tr>') + '</tbody></table>';
    if (focused != null) { var f = $('tl').querySelector('tr[data-i="' + focused + '"]'); if (f) { f.focus({ preventScroll: true }); } }
    fit();
  }
  function rowOf(e) { var tr = e.target.closest ? e.target.closest('tr[data-i]') : null; return tr ? rowsShown[+tr.getAttribute('data-i')] : null; }
  function toggle(m) { openId = openId === m.id ? null : m.id; $('tip').hidden = true; draw(); }
  $('tl').addEventListener('click', function (e) { var m = rowOf(e); if (m) { toggle(m); } });
  $('tl').addEventListener('keydown', function (e) { var m = rowOf(e); if (m && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(m); } });
  $('tl').addEventListener('mousemove', function (e) {
    var m = rowOf(e), tip = $('tip');
    if (!m || m.status === 'WAITING' || !e.target.closest('.plot')) { tip.hidden = true; return; }
    tip.innerHTML = '<b>' + esc(m.number) + '</b> · ' + esc(m.robot) + '<br>' + stages(m).map(function (s) { return esc(s.name) + ': <b>' + dur(s.to - s.from) + '</b>'; }).join('<br>');
    tip.hidden = false;
    tip.style.left = Math.min(e.clientX + 14, document.documentElement.clientWidth - tip.offsetWidth - 8) + 'px';
    tip.style.top = (e.clientY + 18) + 'px';
  });
  $('tl').addEventListener('mouseleave', function () { $('tip').hidden = true; });

  /* the hidden fields (as page.js reads them) */
  function watch(path, cb) {
    var el = null, last = null;
    function read() {
      var ps = el.querySelectorAll('p'), t = ((ps.length ? ps[ps.length - 1] : el).textContent || '').trim();
      if (!t || t === last || (t.charAt(0) !== '{')) { return; }
      last = t;
      try { cb(JSON.parse(t)); } catch (e) { $('sub').textContent = 'The mission data could not be read: ' + e.message; }
    }
    function attach() {
      if (el && el.isConnected) { return; }
      el = PDOC ? PDOC.querySelector('[data-data-path="' + path + '"]') : null;
      if (el) { new MutationObserver(read).observe(el, { subtree: true, childList: true, characterData: true }); read(); }
    }
    attach(); setInterval(attach, 1000);
  }
  function fit() {
    try {
      var fe = window.frameElement; if (!fe) { return; }
      if (!fe.__sized) {
        fe.__sized = true; fe.style.width = '100%'; fe.style.border = '0'; fe.style.display = 'block';
        for (var i = 0, p = fe.parentElement; i < 4 && p; i++, p = p.parentElement) { if (i < 2) { p.style.width = '100%'; p.style.flex = '1 1 auto'; } p.style.margin = '0'; p.style.padding = '0'; }
      }
      var hgt = Math.max(500, root.offsetHeight);
      if (Math.abs(fe.offsetHeight - hgt) > 4) { fe.style.height = hgt + 'px'; }
    } catch (e) { /* cross-origin */ }
  }
  watch('simsHistory', onHistory); watch('simsMission', onMission);
  if (window.__DATA__) { onHistory(window.__DATA__); }   /* the test page */
  setInterval(function () { if (!document.hidden) { draw(); } }, 5000);
  fit();
})();
