/* kit.js: HTML-string ports of the shared-ui kit components (D:\dev\shared-ui) for pages that can't run React.
 *   pillLogic.ts       toneFor, humanize
 *   Pill.tsx           pill, statusPill, pillGroup
 *   Cards.tsx          kpiTile, surfaceCard, sparkline
 *   charts/Gauges.tsx  angularGauge (semi sweep, needle, status bands)
 *   charts/chartTheme  chartTheme() resolves the --mes-* tokens to plain colours for SVG
 * Markup and class names match the kit, so kit.css styles them the same way. Window global: FzKit. */
(function () {
  'use strict';
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  /* ---- pillLogic.ts ---- */
  var MAP = [
    [/^(running|run|active|ok|good|pass|passed|complete|completed|done|approved|released|shipped|delivered|closed|resolved|success|succeeded|healthy|online|available|ready|in.?spec|accepted|paid|connected|streaming|execute|armed( \(ok\))?|no alarm|normal|forward flow|on)$/, 'ok'],
    [/^(pending|waiting|on.?hold|hold|review|in.?review|awaiting|warning|warn|slow|degraded|overdue|expiring|partial|at.?risk|needs.?attention|late|held|holding|suspended|suspending|interrupted|feed hold|optional stop|pause)$/, 'warning'],
    [/^(failed|fail|error|rejected|down|fault|faulted|alarm|critical|breakdown|cancelled|canceled|denied|expired|blocked|nonconforming|nc|out.?of.?spec|recalled|quarantined|triggered|aborted|aborting|diverting|stop|servo|abort|system|offline|unavailable)$/, 'error'],
    [/^(in.?progress|processing|open|new.?info|info|scheduled|planned|queued|started|running.?late|assigned|submitted|starting|clearing|resetting|unholding|unsuspending|completing|allowed to start|start requested|connecting)$/, 'info'],
    [/^(idle|standby|starved|paused|waiting.?on.?material|blocked)$/, 'idle'],
    [/^(stopped|stopping|e.?stop|halted|program stopped)$/, 'stopped'],
    [/^(setup|set.?up|changeover|cleaning|calibration|calibrating|trial)$/, 'setup'],
    [/^(maintenance|pm|repair|service|servicing|inspection)$/, 'maintenance'],
    [/^(off|unknown|disabled|inactive|archived|retired|no.?data|disconnected|closed valve|no flow|not cutting)$/, 'offline'],
    [/^(draft|new|created|todo|to.?do|none|n\/a|default)$/, 'neutral']
  ];
  function toneFor(status) {
    var s = String(status == null ? '' : status).trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
    if (!s) { return 'neutral'; }
    var compact = s.replace(/ /g, '');
    for (var i = 0; i < MAP.length; i++) { if (MAP[i][0].test(s) || MAP[i][0].test(compact)) { return MAP[i][1]; } }
    return 'neutral';
  }
  function humanize(v) {
    var s = String(v == null ? '' : v).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
    return s ? s[0].toUpperCase() + s.slice(1) : '';
  }

  /* ---- Pill.tsx ---- opts: { tone, variant: soft|solid|outline|dot, size: sm|md|lg, dot, pulse, count, caps, title } */
  function pill(label, o) {
    o = o || {};
    var variant = o.variant || 'soft';
    var dot = o.dot || o.pulse || variant === 'dot';
    return '<span class="fz-pill" data-tone="' + (o.tone || 'neutral') + '" data-variant="' + variant + '" data-size="' + (o.size || 'md') + '"'
      + (o.pulse ? ' data-pulse="true"' : '') + (o.caps ? ' data-caps="true"' : '') + ' title="' + esc(o.title || label) + '">'
      + (dot ? '<span class="fz-pill-dot" aria-hidden="true"></span>' : '')
      + '<span class="fz-pill-label">' + esc(label) + '</span>'
      + (o.count != null ? '<span class="fz-pill-count">' + esc(o.count) + '</span>' : '') + '</span>';
  }
  function statusPill(status, label, o) { o = o || {}; o.tone = o.tone || toneFor(label != null ? label : status); if (o.dot == null) { o.dot = true; } return pill(label != null ? label : humanize(status), o); }
  function pillGroup(items) { return '<div class="fz-pill-group" role="list">' + items.map(function (x) { return '<span role="listitem" style="display:inline-flex;min-width:0;max-width:100%">' + x + '</span>'; }).join('') + '</div>'; }

  /* ---- Cards.tsx ---- */
  /* SurfaceCard shell: returns { el, body } (body is where content goes) */
  function surfaceCard(title, subtitle) {
    var el = document.createElement('div'); el.className = 'fz-card fz-sc';
    el.innerHTML = '<div class="fz-sc-head"><div style="min-width:0;flex:1"><div class="fz-sc-title"></div><div class="fz-sc-sub"></div></div><div class="fz-sc-actions"></div></div><div class="fz-sc-body"></div>';
    el.querySelector('.fz-sc-title').textContent = title || '';
    var sub = el.querySelector('.fz-sc-sub'); if (subtitle) { sub.textContent = subtitle; } else { sub.remove(); }
    return { el: el, body: el.querySelector('.fz-sc-body'), actions: el.querySelector('.fz-sc-actions') };
  }
  /* KpiTile shell: returns { el, set({ value, unit, size, wrap, status, caption, sparkline, valueHtml }) }
     A value that doesn't fit ellipsizes (wrap: up to two lines first) and carries its full text as a tooltip. */
  function kpiTile(label) {
    var el = document.createElement('div'); el.className = 'fz-card fz-kpi'; el.setAttribute('role', 'group'); el.setAttribute('aria-label', label);
    el.innerHTML = '<div class="fz-kpi-label"></div><div class="fz-kpi-value"></div><div class="fz-kpi-foot"><div style="min-width:0"><div class="fz-caption"></div></div><div class="sl" style="flex:none"></div></div>';
    el.querySelector('.fz-kpi-label').textContent = label; el.querySelector('.fz-kpi-label').title = label;
    var val = el.querySelector('.fz-kpi-value'), cap = el.querySelector('.fz-caption'), sl = el.querySelector('.sl');
    return { el: el, set: function (p) {
      var size = p.size || 'md', txt = p.value == null || p.value === '' ? '—' : String(p.value);
      val.innerHTML = p.valueHtml != null ? p.valueHtml : '<div class="v fz-kpi-' + size + (p.wrap ? ' wrap' : '') + '" title="' + esc(txt + (p.unit ? ' ' + p.unit : '')) + '">' + esc(txt) + '</div>' + (p.unit ? '<span class="fz-kpi-unit">' + esc(p.unit) + '</span>' : '');
      cap.innerHTML = p.caption || ''; cap.title = cap.textContent;
      sl.innerHTML = p.sparkline || '';
      /* status rail: inset 5px of the tone's graphic colour */
      if (p.status) { el.setAttribute('data-rail', p.status); el.style.boxShadow = 'inset 5px 0 0 var(--mes-status-' + p.status + '-graphic), var(--mes-elev-1)'; }
      else { el.removeAttribute('data-rail'); el.style.boxShadow = ''; }
    } };
  }
  function sparkline(data, o) {
    o = o || {}; var w = o.width || 96, h = o.height || 28, color = o.color || chartTheme().series[0];
    if (!data || data.length < 2) { return ''; }
    var lo = Infinity, hi = -Infinity; data.forEach(function (v) { lo = Math.min(lo, v); hi = Math.max(hi, v); });
    var span = hi - lo || 1, pad = 2;
    var pts = data.map(function (v, i) { return [pad + (i / (data.length - 1)) * (w - pad * 2), h - pad - ((v - lo) / span) * (h - pad * 2)]; });
    var line = pts.map(function (p, i) { return (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join('');
    var last = pts[pts.length - 1];
    return '<svg width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" aria-hidden="true" style="display:block;overflow:visible">'
      + '<path d="' + line + 'L' + last[0] + ' ' + h + 'L' + pts[0][0] + ' ' + h + 'Z" fill="' + color + '" opacity="0.14"/>'
      + '<path d="' + line + '" fill="none" stroke="' + color + '" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round"/>'
      + '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="2.5" fill="' + color + '"/></svg>';
  }

  /* ---- charts/chartTheme.ts ---- */
  var LIGHT = { surface: '#FFFFFF', grid: '#D0D0D0', axis: '#6B6B6B', label: '#424242', text: '#141414',
    series: ['#0072B2', '#CC7824', '#056130', '#B264F7', '#F20D80', '#6F5A06', '#089B96', '#595959'],
    status: { ok: '#188B3F', warning: '#A8690B', error: '#D92C26', info: '#2677D9', neutral: '#4A4A4A', idle: '#1B8598', stopped: '#D92680', setup: '#6E26D9', maintenance: '#C35822', offline: '#2B2B2B' } };
  var DARK = { surface: '#222222', grid: '#454545', axis: '#9A9A9A', label: '#C8C8C8', text: '#F5F5F5',
    series: ['#56B4E9', '#CC7824', '#0CE471', '#A055F6', '#E40C4D', '#E4B90C', '#308191', '#B5B5B5'],
    status: { ok: '#5ED67C', warning: '#FFD04D', error: '#FF9890', info: '#7FBFFF', neutral: '#C9C9C9', idle: '#4DD0E1', stopped: '#FF8FC0', setup: '#C4A3FF', maintenance: '#FFA060', offline: '#B8B8B8' } };
  function chartTheme() { return document.documentElement.getAttribute('data-theme') === 'dark' ? DARK : LIGHT; }

  /* ---- charts/Gauges.tsx AngularGauge, sweep 'semi', style 'needle' ----
     opts: { value, min, max, unit, label, format, ranges: [{ from, to, tone }] } */
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function polar(cx, cy, r, deg) { var a = (deg - 90) * Math.PI / 180; return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) }; }
  function arcPath(cx, cy, r0, r1, a0, a1) {
    var large = Math.abs(a1 - a0) > 180 ? 1 : 0, p0 = polar(cx, cy, r1, a0), p1 = polar(cx, cy, r1, a1), q1 = polar(cx, cy, r0, a1), q0 = polar(cx, cy, r0, a0);
    return 'M' + p0.x.toFixed(2) + ' ' + p0.y.toFixed(2) + 'A' + r1 + ' ' + r1 + ' 0 ' + large + ' 1 ' + p1.x.toFixed(2) + ' ' + p1.y.toFixed(2)
      + 'L' + q1.x.toFixed(2) + ' ' + q1.y.toFixed(2) + 'A' + r0 + ' ' + r0 + ' 0 ' + large + ' 0 ' + q0.x.toFixed(2) + ' ' + q0.y.toFixed(2) + 'Z';
  }
  function niceTicks(min, max, n) {
    var span = max - min; if (!(span > 0)) { return [min]; }
    var step = Math.pow(10, Math.floor(Math.log10(span / n))), err = span / n / step;
    if (err >= 7.5) { step *= 10; } else if (err >= 3.5) { step *= 5; } else if (err >= 1.5) { step *= 2; }
    var out = []; for (var v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) { out.push(+v.toFixed(10)); } return out;
  }
  function compact(v) { var a = Math.abs(v); return a >= 1e6 ? (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M' : a >= 1e3 ? (v / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'k' : String(+v.toFixed(2)); }
  function angularGauge(o) {
    var t = chartTheme(), W = 260, H = 200, m = 8, tickPad = 24;
    var min = o.min == null ? 0 : o.min, max = o.max == null ? 100 : o.max;
    var raw = typeof o.value === 'number' && isFinite(o.value) ? o.value : null, v = clamp(raw == null ? min : raw, min, max);
    var r = Math.max(30, Math.min((W - 2 * m) / 2 - tickPad, H - m - tickPad - 78)), cx = W / 2, cy = m + tickPad + r, th = clamp(r * 0.2, 8, 30);
    var ang = function (x) { return -90 + 180 * (clamp(x, min, max) - min) / ((max - min) || 1); };
    var rs = (o.ranges || []).map(function (g) { return { from: g.from, to: g.to, color: t.status[g.tone] || t.status.ok }; });
    var cur = null; rs.forEach(function (g) { if (raw != null && raw >= g.from && raw <= g.to) { cur = g; } });
    var fmt = o.format || function (x) { return String(+x.toFixed(2)); };
    var valueSize = clamp(r * 0.3, 16, 36), textY = cy + 24 + valueSize * 0.5;
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" style="display:block;max-width:' + W + 'px;margin:0 auto" role="img" aria-label="' + esc((o.label || 'Gauge') + ': ' + (raw == null ? 'no value' : fmt(raw) + (o.unit ? ' ' + o.unit : ''))) + '">';
    s += '<text x="' + cx + '" y="' + textY + '" text-anchor="middle" dominant-baseline="middle" font-size="' + valueSize + '" font-weight="600" fill="' + (cur ? cur.color : t.text) + '" style="font-variant-numeric:tabular-nums">' + esc(raw == null ? '-' : fmt(raw))
      + (o.unit ? '<tspan font-size="' + Math.max(11, valueSize * 0.5) + '" fill="' + t.label + '" font-weight="400" dx="3">' + esc(o.unit) + '</tspan>' : '') + '</text>';
    niceTicks(min, max, 5).forEach(function (tv) { var lp = polar(cx, cy, r + 16, ang(tv)); s += '<text x="' + lp.x.toFixed(1) + '" y="' + lp.y.toFixed(1) + '" text-anchor="middle" dominant-baseline="middle" font-size="11" fill="' + t.label + '">' + compact(tv) + '</text>'; });
    s += '<path d="' + arcPath(cx, cy, r - th, r, -90, 90) + '" fill="' + t.grid + '" opacity="' + (rs.length ? 0 : 0.7) + '"/>';
    rs.forEach(function (g) { s += '<path d="' + arcPath(cx, cy, r - th, r, ang(g.from), ang(g.to)) + '" fill="' + g.color + '" stroke="' + t.surface + '" stroke-width="1"/>'; });
    niceTicks(min, max, 5).forEach(function (tv) { var p0 = polar(cx, cy, r + 1, ang(tv)), p1 = polar(cx, cy, r + 6, ang(tv)); s += '<line x1="' + p0.x.toFixed(1) + '" y1="' + p0.y.toFixed(1) + '" x2="' + p1.x.toFixed(1) + '" y2="' + p1.y.toFixed(1) + '" stroke="' + t.axis + '" stroke-width="1"/>'; });
    if (raw != null) {
      var av = ang(v), tip = polar(cx, cy, r - th * 0.25, av), b1 = polar(cx, cy, 5, av + 90), b2 = polar(cx, cy, 5, av - 90);
      s += '<polygon points="' + tip.x.toFixed(1) + ',' + tip.y.toFixed(1) + ' ' + b1.x.toFixed(1) + ',' + b1.y.toFixed(1) + ' ' + b2.x.toFixed(1) + ',' + b2.y.toFixed(1) + '" fill="' + t.text + '"/>';
    }
    s += '<circle cx="' + cx + '" cy="' + cy + '" r="7" fill="' + t.text + '" stroke="' + t.surface + '" stroke-width="2"/>';
    if (o.label) { s += '<text x="' + cx + '" y="' + (textY + valueSize * 0.5 + 12) + '" text-anchor="middle" font-size="12" fill="' + t.label + '">' + esc(o.label) + '</text>'; }
    return s + '</svg>';
  }

  /* ---- components/TreeViewPro.tsx look: role=tree, 32px rows, 18px indent, rotating chevron, hover, selection rail ----
     treeView(el, { maxHeight, defaultDepth }) -> { set(nodes) } ; node: { id, label, value, valueHtml, caption, children } */
  var CHEV = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" style="fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round"><path d="M9 6l6 6-6 6"/></svg>';
  /* defaultDepth: folders above this depth open the first time they appear. 'auto' (the default) is one rule for every
     tree: open level after level while the open tree stays within AUTO_ROWS rows (at least the first level). The depth
     and the folders are decided once the data has settled (2 s after the first non-empty set), so a tree that fills in
     message by message doesn't end up half open; a folder the user toggles keeps the user's choice. */
  var AUTO_ROWS = 60;
  function treeView(el, o) {
    o = o || {};
    var open = {}, seen = {}, sel = null, nodes = [], firstAt = 0, depthNow = 1, frozen = false;
    var box = document.createElement('div');
    box.className = 'fz-tree'; box.setAttribute('role', 'tree'); box.tabIndex = 0; box.style.maxHeight = o.maxHeight || '480px';
    el.appendChild(box);
    function leaves(n) { return n.children && n.children.length ? n.children.reduce(function (a, c) { return a + leaves(c); }, 0) : 1; }
    function autoDepth(list) {
      var perDepth = [];
      (function walk(l, d) { l.forEach(function (n) { perDepth[d] = (perDepth[d] || 0) + 1; if (n.children && n.children.length) { walk(n.children, d + 1); } }); })(list, 0);
      var total = 0, d = 0;
      for (var i = 0; i < perDepth.length; i++) { total += perDepth[i]; if (total > AUTO_ROWS) { break; } d = i; }
      return Math.max(1, d);
    }
    function rows(list, depth, out) {
      var settled = firstAt && Date.now() - firstAt > 2000;
      list.forEach(function (n) {
        var kids = n.children && n.children.length;
        if (kids && !seen[n.id]) { if (settled) { seen[n.id] = 1; } if (depth < depthNow) { open[n.id] = 1; } else { delete open[n.id]; } }
        var ex = !!open[n.id];
        out.push('<div class="fz-tree-row' + (sel === n.id ? ' sel' : '') + '" role="treeitem" data-id="' + esc(n.id) + '" aria-level="' + (depth + 1) + '"' + (kids ? ' aria-expanded="' + ex + '"' : '')
          + ' style="padding-inline-start:' + (8 + depth * 18) + 'px">'
          + '<span class="fz-tree-chev' + (kids ? '' : ' leaf') + (ex ? ' open' : '') + '">' + (kids ? CHEV : '') + '</span>'
          + '<span class="fz-tree-label" title="' + esc(n.title || n.label) + '">' + esc(n.label) + '</span>'
          + (kids ? pill(String(leaves(n)), { size: 'sm', tone: 'neutral', title: leaves(n) + ' items' })
            : '<span class="fz-tree-val"' + (n.valueHtml != null ? '' : ' title="' + esc(n.value == null || n.value === '' ? '' : n.value) + '"') + '>' + (n.valueHtml != null ? n.valueHtml : esc(n.value == null || n.value === '' ? '—' : n.value)) + '</span>' + (n.caption ? '<span class="fz-tree-cap">' + esc(n.caption) + '</span>' : ''))
          + '</div>');
        if (kids && ex) { rows(n.children, depth + 1, out); }
      });
      return out;
    }
    function render() {
      if (nodes.length && !firstAt) { firstAt = Date.now(); }
      /* the depth is fixed once the data has settled, so folders that appear later follow the same rule as their siblings */
      if (!frozen) { depthNow = o.defaultDepth == null || o.defaultDepth === 'auto' ? autoDepth(nodes) : o.defaultDepth; frozen = firstAt && Date.now() - firstAt > 2000; }
      var st = box.scrollTop; box.innerHTML = nodes.length ? rows(nodes, 0, []).join('') : '<div class="fz-empty">Waiting for data</div>'; box.scrollTop = st;
    }
    box.addEventListener('click', function (e) {
      var r = e.target.closest('.fz-tree-row'); if (!r) { return; }
      var id = r.getAttribute('data-id');
      if (r.hasAttribute('aria-expanded')) { seen[id] = 1; if (open[id]) { delete open[id]; } else { open[id] = 1; } }
      sel = id; render();
    });
    return { set: function (n) { nodes = n || []; render(); } };
  }
  /* group flat { path: [..], ...leaf } items into nested tree nodes (folders sorted, leaves in path order) */
  function treeFromPaths(items) {
    var root = { children: [], idx: {} };
    items.forEach(function (it) {
      var cur = root, id = '';
      it.path.forEach(function (seg, i) {
        id += '/' + seg;
        if (i === it.path.length - 1) { cur.children.push(Object.assign({ id: id, label: seg }, it.leaf)); return; }
        var f = cur.idx[seg];
        if (!f) { f = { id: id, label: seg, children: [], idx: {} }; cur.idx[seg] = f; cur.children.push(f); }
        cur = f;
      });
    });
    (function sortF(n) { n.children.sort(function (a, b) { var fa = !!a.children, fb = !!b.children; return fa === fb ? 0 : fa ? -1 : 1; }); n.children.forEach(function (c) { if (c.children) { sortF(c); } }); })(root);
    return root.children;
  }

  window.FzKit = { esc: esc, toneFor: toneFor, humanize: humanize, pill: pill, statusPill: statusPill, pillGroup: pillGroup,
    surfaceCard: surfaceCard, kpiTile: kpiTile, sparkline: sparkline, chartTheme: chartTheme, angularGauge: angularGauge,
    treeView: treeView, treeFromPaths: treeFromPaths };
})();
