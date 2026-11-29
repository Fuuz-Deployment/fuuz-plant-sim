/* page.js: the live device dashboard that runs inside a Fuuz screen.
 *
 * The screen is native (canvas): a Form runs the `simsDeviceDashboard` System flow, which returns this page
 * as the srcdoc of an iframe inside a DisplayText element. The srcdoc is same-origin with the Fuuz app, so the
 * page works as the signed-in user, with no data in the flow:
 *   - device health: GraphQL to MFGX_API_URL/application (Device, DeviceGatewayDevice, DeviceGateway), every 15 s;
 *   - live values: the platform's own Socket.IO subscription bus (MFGX_SUBSCRIPTION_URL, path /subscription),
 *     bound to the device's subscription key  mfgx.tenant.<tenant>.deviceSubscription.<type>.<driver>.<device>.<gateway>.<subType>.#
 * window.__DASH__ is the device's layout (devices.mjs), window.__THEME__ the viewer's theme.
 * Plain DOM + SVG, no libraries, so it renders on a plant network with no internet access.
 */
(function () {
  'use strict';
  var C = window.__DASH__ || {};
  var P = {}; try { P = parent; } catch (e) { P = {}; }
  var env = {}; try { env = P.env || (P.window && P.window.env) || {}; } catch (e) { env = {}; }
  var API = env.MFGX_API_URL || (function () { try { return P.location.origin.replace('://', '://api.'); } catch (e) { return ''; } })();
  var SUB = env.MFGX_SUBSCRIPTION_URL || API;
  function token() { try { return P.localStorage.getItem('token'); } catch (e) { return null; } }
  function tenant() { try { return P.localStorage.getItem('tenantId'); } catch (e) { return null; } }

  /* theme */
  var mode = String(window.__THEME__ || '').toLowerCase();
  if (mode !== 'light' && mode !== 'dark') { try { mode = String(JSON.parse(P.localStorage.getItem('settings') || '{}').ThemeMode || '').toLowerCase(); } catch (e) { mode = ''; } }
  document.documentElement.setAttribute('data-theme', mode === 'light' ? 'light' : 'dark');

  /* ---------- helpers ---------- */
  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    if (attrs) { for (var k in attrs) { if (k === 'html') { el.innerHTML = attrs[k]; } else if (k === 'text') { el.textContent = attrs[k]; } else { el.setAttribute(k, attrs[k]); } } }
    (kids || []).forEach(function (c) { if (c != null) { el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); } });
    return el;
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function num(v) { if (typeof v === 'number') { return isFinite(v) ? v : null; } if (typeof v === 'boolean') { return v ? 1 : 0; } if (typeof v === 'string' && v.trim() !== '' && !isNaN(+v)) { return +v; } return null; }
  function fmt(v, dp) {
    if (v == null) { return '—'; }
    if (typeof v === 'boolean') { return v ? 'TRUE' : 'FALSE'; }
    var n = num(v);
    if (n == null) { return typeof v === 'object' ? JSON.stringify(v) : String(v); }
    var d = dp != null ? dp : (Math.abs(n) >= 1000 || Number.isInteger(n) ? 0 : Math.abs(n) >= 100 ? 1 : 2);
    return n.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function ago(t) { if (!t) { return 'never'; } var s = Math.max(0, (Date.now() - t) / 1000); return s < 1.5 ? 'just now' : s < 60 ? Math.round(s) + ' s ago' : s < 3600 ? Math.round(s / 60) + ' min ago' : Math.round(s / 3600) + ' h ago'; }
  function flash(el) { if (!el) { return; } el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
  var ICONS = {
    plc: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 8h2M7 12h2M7 16h2M12 8h5M12 12h5M12 16h5"/>',
    opcua: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4M5 5l3 3M16 16l3 3M19 5l-3 3M8 16l-3 3"/>',
    robot: '<path d="M5 20h8M9 20v-5l5-5M14 10l3-3 2 2-3 3M7 15h4"/><circle cx="9" cy="15" r="2"/>',
    mqtt: '<path d="M4 11a8 8 0 0 1 8 8M4 6a13 13 0 0 1 13 13M5 18h.01"/>',
    mes: '<path d="M4 19V9l8-5 8 5v10M9 19v-6h6v6"/>',
    cnc: '<path d="M4 20h16M6 20V8h12v12M9 8V4h6v4M10 13h4"/>',
    gpu: '<rect x="3" y="6" width="18" height="12" rx="2"/><rect x="7" y="9" width="6" height="6"/><path d="M16 9h2M16 12h2M16 15h2M6 3v3M10 3v3M14 3v3M18 3v3M6 18v3M10 18v3M14 18v3M18 18v3"/>',
    ok: '<path d="M5 12l5 5 9-10"/>', bad: '<path d="M6 6l12 12M18 6L6 18"/>', unk: '<path d="M12 8v5M12 16h.01"/><circle cx="12" cy="12" r="9"/>'
  };
  function icon(n) { return '<svg viewBox="0 0 24 24">' + (ICONS[n] || ICONS.unk) + '</svg>'; }
  var PALETTE = ['#7c5cff', '#03caaf', '#f59e0b', '#3b82f6', '#ec4899', '#22c55e', '#f97316', '#06b6d4'];

  /* ---------- store ---------- */
  var HIST = 240;
  var S = {};            /* key -> { v, n, at, count, hist:[[t,n]] } */
  var total = 0, rateWin = [], connected = false, lastErr = null, lastMsgAt = 0, raw = [];
  window.__DASH_DEBUG__ = { store: S, raw: raw, feed: function (ev, bk, st) { onMessage(ev, bk, st); } };
  function put(key, v, t) {
    var s = S[key] || (S[key] = { v: null, n: null, at: 0, count: 0, hist: [] });
    s.v = v; s.at = t; s.count++;
    var n = num(v); s.n = n;
    if (n != null) { s.hist.push([t, n]); if (s.hist.length > HIST) { s.hist.shift(); } }
    dirty[key] = 1;
  }
  function unwrap(v) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('parsedValue' in v || 'values' in v || 'message' in v) { return v; }
      if ('value' in v) { return v.value; }
      if ('tagValue' in v) { return v.tagValue; }
    }
    return v;
  }
  /* Derived keys: words / float pairs / bits pulled out of register blocks (devices.mjs `derive`). */
  function derive(key, v, t) {
    var ds = (C.derive || {})[key]; if (!ds) { return; }
    var arr = v && !Array.isArray(v) && v.values ? v.values : v; if (!Array.isArray(arr)) { return; }
    ds.forEach(function (d) {
      var x;
      if (d.float) { var lo = arr[d.i] & 0xFFFF, hi = arr[d.i + 1] & 0xFFFF; var b = new DataView(new ArrayBuffer(4)); b.setUint16(0, hi); b.setUint16(2, lo); x = b.getFloat32(0); }
      else if (d.bit != null) { x = !!arr[d.bit]; }
      else if (d.u32) { x = (arr[d.i] & 0xFFFF) * 65536 + (arr[d.i + 1] & 0xFFFF); }
      else if (d.bits) { x = []; for (var bi = 0; bi < d.bits; bi++) { x.push(!!(((arr[d.i] & 0xFFFF) >> bi) & 1)); } }
      else { x = arr[d.i]; if (d.invalid != null && (x & 0xFFFF) === d.invalid) { x = null; } else { if (d.signed && x > 32767) { x -= 65536; } if (d.scale) { x = +(x * d.scale).toFixed(4); } } }
      if (d.map) { x = d.map[String(x)] != null ? d.map[String(x)] : x; }
      put(d.key, x, t);
    });
  }
  /* UNS + Sparkplug: topic trees. */
  var UNS = {}, SPB = { types: {}, nodes: {} };
  function ingestMqtt(key, v, t) {
    if (!v || !v.topic) { return; }
    if (key === (C.uns || {}).key) {
      var parts = String(v.topic).split('/'), base = (C.uns.prefix || 'acme/detroit').split('/').length;
      var area = parts[base] || '?', dev = parts[base + 1] || '?', metric = parts.slice(base + 2).join('/') || '(value)';
      var pv = v.parsedValue; var val = pv && typeof pv === 'object' && 'value' in pv ? pv.value : pv;
      var d = UNS[dev] || (UNS[dev] = { area: area, m: {}, count: 0, at: 0 });
      d.m[metric] = { v: val, q: pv && pv.quality, at: t }; d.count++; d.at = t;
      dirty.__uns = 1;
    } else if (key === (C.sparkplug || {}).key) {
      var p = String(v.topic).split('/');   /* spBv1.0/<group>/<type>/<edge>[/<device>] */
      var ty = p[2] || '?', node = p[3] ? p[3] + (p[4] ? ' / ' + p[4] : '') : '?';
      SPB.types[ty] = (SPB.types[ty] || 0) + 1; SPB.nodes[node] = (SPB.nodes[node] || 0) + 1;
      dirty.__spb = 1;
    }
  }
  /* MTConnect: the edge flow posts one shaped snapshot per poll to the HTTP Server subscription
     ({ body: { machine, availability, execution, ..., conditions, values: { dataItem: value } }, query, parameters }) */
  function ingestMtc(m, t) {
    var s = m && m.body && typeof m.body === 'object' ? m.body : m;
    if (!s || typeof s !== 'object') { return; }
    ['availability', 'execution', 'controllerMode', 'emergencyStop', 'program', 'partCount', 'device', 'agentVersion'].forEach(function (k) { if (s[k] !== undefined) { put(k, s[k], t); } });
    put('snapshot', (S.snapshot ? S.snapshot.n || 0 : 0) + 1, t);
    put('conditions', s.conditions || [], t);
    var vals = s.values || {};
    Object.keys(vals).forEach(function (k) { put('v:' + k, vals[k], t); });
  }
  /* AI data center: the edge flow posts { body: { gpus: { temp, util, power, thr }, summary } } every poll */
  var HM = null;
  function ingestAidc(m, t) {
    var s = m && m.body && typeof m.body === 'object' ? m.body : m;
    if (!s || typeof s !== 'object') { return; }
    if (s.gpus && s.gpus.temp) { HM = { gpus: s.gpus, at: t }; dirty.__hm = 1; }
    var sm = s.summary || {};
    Object.keys(sm).forEach(function (k) { put('g:' + k, sm[k], t); });
    put('g:status', s.status || (s.error ? 'unreachable' : '?'), t);
    put((C.streams && C.streams[1] && C.streams[1].subKey) || 'gpu', sm.gpusReporting != null ? sm.gpusReporting + ' GPUs · ' + fmt(sm.powerKw, 1) + ' kW · max ' + fmt(sm.tempMax, 0) + ' °C' : (s.status || 'no data'), t);
  }
  function onMessage(ev, bk, stream) {
    var t = Date.now();
    var m = ev && ev.body !== undefined ? ev.body : ev;
    if (typeof m === 'string') { try { m = JSON.parse(m); } catch (e) { /* keep string */ } }
    var topic = (ev && (ev.routingKey || ev.topic)) || (m && (m.routingKey || m.topic)) || '';
    var val = m && typeof m === 'object' && 'value' in m && Object.keys(m).length <= 4 ? m.value : (m && m.payload !== undefined ? m.payload : m);
    if (raw.length < 8) { raw.push({ bk: bk, ev: ev }); }
    var key = String(topic).split('.').pop();
    if (stream && stream.kind === 'aidc') { key = stream.subKey; }
    if (!key || !(C.subs && C.subs[key])) {
      /* the routing key may be the bare subscription id: sims.<device>.<key> */
      var id = (m && (m.deviceSubscriptionId || m.subscriptionId)) || '';
      if (id) { key = String(id).split('.').pop(); }
    }
    if (!key) { return; }
    total++; rateWin.push(t); lastMsgAt = t;
    if (C.kind === 'mtc') { ingestMtc(m, t); return; }
    if (stream && stream.kind === 'aidc') { ingestAidc(m, t); return; }
    var v = unwrap(val);
    put(key, C.kind === 'mqtt' ? (v && v.topic ? v.topic : v) : v, t);
    derive(key, val, t);
    if (C.kind === 'mqtt') { ingestMqtt(key, val, t); }
  }

  /* ---------- live socket ---------- */
  var socket = null;
  function bindingKey(st) {
    /* streamDevice/subKey: a device whose values arrive on another device's subscription (MTConnect via the HTTP Server) */
    st = st || C;
    var dev = st.streamDevice || st.device || C.device;
    return ['mfgx', 'tenant', tenant(), 'deviceSubscription', st.driverType || C.driverType, st.driver || C.driver, dev, st.gateway || C.gateway, st.subType || C.subType, st.subKey ? 'sims.' + dev + '.' + st.subKey : '#'].join('.');
  }
  /* streams: C.streams (several subscriptions, e.g. Modbus + an HTTP snapshot) or the device's own */
  function streams() { return C.streams && C.streams.length ? C.streams : [null]; }
  function loadIO() {
    if (window.io) { return Promise.resolve(window.io); }
    return fetch(SUB + '/subscription/socket.io.js').then(function (r) { return r.text(); }).then(function (src) {
      var s = document.createElement('script'); s.textContent = src; document.head.appendChild(s); return window.io;
    });
  }
  function connect() {
    loadIO().then(function (io) {
      if (!io) { lastErr = 'socket client unavailable'; return; }
      var sts = streams();
      socket = io(SUB, { path: '/subscription', transports: ['websocket', 'polling'], query: { sessionId: 'dash' + Date.now().toString(16) + Math.random().toString(16).slice(2), authenticationToken: token() }, reconnection: true });
      function fresh() { try { socket.io.opts.query.authenticationToken = token(); } catch (e) { /* ignore */ } }
      socket.on('connect', function () { connected = true; lastErr = null; sts.forEach(function (st) { socket.emit('subscribe', { bindingKey: bindingKey(st), idleQueueTtl: 600000 }); }); });
      socket.on('disconnect', function () { connected = false; });
      socket.on('connect_error', function (e) { connected = false; fresh(); lastErr = (e && e.message) || 'connect error'; });
      try { socket.io.on('reconnect_attempt', fresh); } catch (e) { /* ignore */ }
      socket.on('reauthenticate', function () { fresh(); try { socket.disconnect(); socket.connect(); } catch (e) { /* ignore */ } });
      sts.forEach(function (st) {
        var bk = bindingKey(st);
        socket.on('subscription:' + bk, function (ev) { onMessage(ev, bk, st); });
        socket.on('error:' + bk, function (e) { lastErr = (e && (e.jse_shortmsg || e.message)) || 'subscribe error'; });
      });
    }).catch(function (e) { lastErr = (e && e.message) || 'socket load failed'; });
  }

  /* ---------- health (GraphQL as the viewer) ---------- */
  var HEALTH = null, SUBS = [], healthErr = null;
  function gql(q) {
    return fetch(API + '/application', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() }, body: JSON.stringify({ query: q }) }).then(function (r) { return r.json(); });
  }
  function loadHealth() {
    var d = JSON.stringify(C.device);
    var q = 'query{ deviceGatewayDevice(where:{deviceId:{_eq:' + d + '}}){ edges{ node{ id statusOk statusMessage statusLastUpdatedAt deviceMetrics'
      + ' deviceGateway{ id name statusOk statusMessage socketActive statusLastUpdatedAt applicationVersion }'
      + ' device{ id name description active statusOk statusMessage statusLastUpdatedAt deviceDriver{ name } } } } }'
      + ' deviceSubscription(where:{deviceGatewayDevice:{deviceId:{_eq:' + d + '}}}, first:200){ edges{ node{ id name description updateFrequencySeconds } } } }';
    gql(q).then(function (r) {
      if (r.errors) { healthErr = r.errors[0].message; return; }
      healthErr = null;
      var e = r.data.deviceGatewayDevice.edges; HEALTH = e.length ? e[0].node : null;
      SUBS = r.data.deviceSubscription.edges.map(function (x) { return x.node; });
      renderHealth(); buildTable();
    }).catch(function (e) { healthErr = e.message; renderHealth(); });
  }

  /* ---------- charts (SVG) ---------- */
  function arc(cx, cy, r, a0, a1) {
    var p0 = [cx + r * Math.cos(a0), cy + r * Math.sin(a0)], p1 = [cx + r * Math.cos(a1), cy + r * Math.sin(a1)];
    return 'M' + p0[0].toFixed(2) + ' ' + p0[1].toFixed(2) + ' A' + r + ' ' + r + ' 0 ' + (a1 - a0 > Math.PI ? 1 : 0) + ' 1 ' + p1[0].toFixed(2) + ' ' + p1[1].toFixed(2);
  }
  var gid = 0;
  function gaugeSvg(w, n) {
    var id = 'g' + (gid++), min = w.min || 0, max = w.max == null ? 100 : w.max;
    var f = n == null ? 0 : Math.max(0, Math.min(1, (n - min) / (max - min)));
    var A0 = Math.PI * 0.75, A1 = Math.PI * 2.25, a = A0 + (A1 - A0) * f;
    var col = '#03caaf'; (w.bands || []).forEach(function (b) { if (n != null && n >= b[0]) { col = b[1]; } });
    var s = '<svg class="gauge" viewBox="0 0 200 150" width="100%" style="max-width:240px">'
      + '<defs><linearGradient id="' + id + '" x1="0" x2="1"><stop offset="0" stop-color="#5b30df"/><stop offset="1" stop-color="' + col + '"/></linearGradient>'
      + '<filter id="' + id + 'f"><feGaussianBlur stdDeviation="3"/></filter></defs>'
      + '<path d="' + arc(100, 92, 70, A0, A1) + '" stroke="var(--line2)" stroke-width="12" fill="none" stroke-linecap="round"/>';
    if (n != null && f > 0.001) {
      s += '<path d="' + arc(100, 92, 70, A0, a) + '" stroke="url(#' + id + ')" stroke-width="12" fill="none" stroke-linecap="round" filter="url(#' + id + 'f)" opacity=".55"/>'
        + '<path d="' + arc(100, 92, 70, A0, a) + '" stroke="url(#' + id + ')" stroke-width="12" fill="none" stroke-linecap="round"/>';
    }
    for (var i = 0; i <= 10; i++) { var ta = A0 + (A1 - A0) * i / 10, r1 = 56, r2 = i % 5 ? 52 : 48; s += '<line x1="' + (100 + r1 * Math.cos(ta)).toFixed(1) + '" y1="' + (92 + r1 * Math.sin(ta)).toFixed(1) + '" x2="' + (100 + r2 * Math.cos(ta)).toFixed(1) + '" y2="' + (92 + r2 * Math.sin(ta)).toFixed(1) + '" stroke="var(--tx3)" stroke-width="1.2"/>'; }
    s += '<text x="100" y="98" text-anchor="middle" font-size="30" font-weight="700" fill="var(--tx)">' + esc(fmt(n, w.dp)) + '</text>'
      + '<text x="100" y="118" text-anchor="middle" font-size="11" fill="var(--tx2)">' + esc(w.unit || '') + '</text>'
      + '<text x="38" y="146" text-anchor="middle" class="axis">' + fmt(min, 0) + '</text><text x="162" y="146" text-anchor="middle" class="axis">' + fmt(max, 0) + '</text></svg>';
    return s;
  }
  function smooth(pts) {
    if (pts.length < 3) { return pts.map(function (p, i) { return (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join(''); }
    var d = 'M' + pts[0][0].toFixed(1) + ' ' + pts[0][1].toFixed(1);
    for (var i = 0; i < pts.length - 1; i++) {
      var p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      var c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6], c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
      d += 'C' + c1[0].toFixed(1) + ' ' + c1[1].toFixed(1) + ' ' + c2[0].toFixed(1) + ' ' + c2[1].toFixed(1) + ' ' + p2[0].toFixed(1) + ' ' + p2[1].toFixed(1);
    }
    return d;
  }
  function trendSvg(series, opts) {
    var W = 640, H = opts.h || 220, L = 46, R = 12, T = 12, B = 24, now = Date.now(), span = (opts.span || 180) * 1000;
    var first = Infinity; series.forEach(function (s) { var hs = S[s.key] ? S[s.key].hist : []; if (hs.length) { first = Math.min(first, hs[0][0]); } });
    if (isFinite(first)) { span = Math.max(20000, Math.min(span, (now - first) * 1.05)); }
    var lo = Infinity, hi = -Infinity;
    series.forEach(function (s) { s.pts = (S[s.key] ? S[s.key].hist : []).filter(function (p) { return p[0] >= now - span; }); s.pts.forEach(function (p) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }); });
    if (opts.min != null) { lo = Math.min(lo, opts.min); } if (opts.max != null) { hi = Math.max(hi, opts.max); }
    if (!isFinite(lo)) { lo = 0; hi = 1; } if (hi - lo < 1e-9) { hi = lo + Math.max(1, Math.abs(lo) * 0.1); lo -= (hi - lo) * 0.5; }
    var pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
    function X(t) { return L + (W - L - R) * (1 - (now - t) / span); } function Y(v) { return T + (H - T - B) * (1 - (v - lo) / (hi - lo)); }
    var s = '<svg class="trend" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" style="height:' + H + 'px"><defs>';
    series.forEach(function (sr, i) { var c = sr.color || PALETTE[i % PALETTE.length]; sr.c = c; s += '<linearGradient id="tg' + gid + i + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + c + '" stop-opacity=".38"/><stop offset="1" stop-color="' + c + '" stop-opacity="0"/></linearGradient>'; });
    s += '</defs>';
    for (var g = 0; g <= 4; g++) { var gv = lo + (hi - lo) * g / 4, gy = Y(gv); s += '<line class="gridl" x1="' + L + '" x2="' + (W - R) + '" y1="' + gy.toFixed(1) + '" y2="' + gy.toFixed(1) + '"/><text class="axis" x="' + (L - 6) + '" y="' + (gy + 3).toFixed(1) + '" text-anchor="end">' + esc(fmt(gv)) + '</text>'; }
    for (var k = 0; k <= 3; k++) { var tx = L + (W - L - R) * k / 3; s += '<text class="axis" x="' + tx.toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle">' + (k === 3 ? 'now' : '-' + Math.round((span / 1000) * (1 - k / 3)) + 's') + '</text>'; }
    series.forEach(function (sr, i) {
      if (!sr.pts.length) { return; }
      var pts = sr.pts.map(function (p) { return [X(p[0]), Y(p[1])]; });
      if (sr.step) { var st = []; pts.forEach(function (p, j) { if (j) { st.push([p[0], pts[j - 1][1]]); } st.push(p); }); st.push([W - R, pts[pts.length - 1][1]]); pts = st; } else { pts.push([W - R, pts[pts.length - 1][1]]); }
      var line = sr.step ? pts.map(function (p, j) { return (j ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join('') : smooth(pts);
      if (series.length <= 2) { s += '<path d="' + line + 'L' + pts[pts.length - 1][0].toFixed(1) + ' ' + (H - B) + 'L' + pts[0][0].toFixed(1) + ' ' + (H - B) + 'Z" fill="url(#tg' + gid + i + ')"/>'; }
      s += '<path d="' + line + '" fill="none" stroke="' + sr.c + '" stroke-width="2.2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>';
      var lp = pts[pts.length - 2] || pts[0]; s += '<circle cx="' + lp[0].toFixed(1) + '" cy="' + lp[1].toFixed(1) + '" r="3.5" fill="' + sr.c + '"/>';
    });
    gid++;
    return s + '</svg>';
  }
  function spark(key) {
    var hst = S[key] ? S[key].hist.slice(-60) : []; if (hst.length < 2) { return '<svg width="120" height="26"></svg>'; }
    var lo = Infinity, hi = -Infinity; hst.forEach(function (p) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }); if (hi - lo < 1e-9) { hi = lo + 1; lo -= 1; }
    var t0 = hst[0][0], t1 = hst[hst.length - 1][0] || t0 + 1;
    var pts = hst.map(function (p) { return [2 + 116 * (p[0] - t0) / Math.max(1, t1 - t0), 23 - 20 * (p[1] - lo) / (hi - lo)]; });
    return '<svg width="120" height="26"><path d="' + smooth(pts) + '" fill="none" stroke="#03caaf" stroke-width="1.6"/></svg>';
  }

  /* ---------- layout ---------- */
  var root = document.getElementById('root');
  var W = {};    /* widget id -> { w, el } */
  var dirty = {};
  function sub(key) { return (C.subs || {})[key] || {}; }

  function buildHeader() {
    var hdr = h('div', { class: 'hdr' }, [
      h('div', { class: 'tile', html: icon(C.icon) }),
      h('div', null, [h('div', { class: 'ttl', text: C.title }), h('div', { class: 'sub', text: C.subtitle || '' }),
        h('div', { class: 'chips', html: (C.chips || []).map(function (c) { return '<span class="chip">' + esc(c) + '</span>'; }).join('') })]),
      h('div', { class: 'sp' }),
      h('div', { class: 'live', id: 'live', html: '<span class="dot" id="ldot"></span><div><b id="lrate">0</b> <span style="color:var(--tx2)">msg/s</span><small id="lstat">connecting…</small></div>' })
    ]);
    root.appendChild(hdr);
    root.appendChild(h('div', { class: 'brand' }));
  }
  function healthCard(id, title) { return h('div', { class: 'card unk', id: id }, [h('h4', { text: title }), h('div', { class: 'hc', html: '<div class="ic">' + icon('unk') + '</div><div><div class="st">…</div><div class="ms"></div></div>' })]); }
  function buildHealth() {
    root.appendChild(h('div', { class: 'sec', text: 'Device health' }));
    root.appendChild(h('div', { class: 'grid g4' }, [healthCard('hDev', 'Device'), healthCard('hLink', 'Device on gateway'), healthCard('hGw', 'Gateway ' + C.gateway), healthCard('hStream', 'Live stream')]));
  }
  function setHealth(id, ok, st, ms) {
    var el = document.getElementById(id); if (!el) { return; }
    el.className = 'card ' + (ok === true ? 'ok' : ok === false ? 'bad' : 'unk');
    el.querySelector('.ic').innerHTML = icon(ok === true ? 'ok' : ok === false ? 'bad' : 'unk');
    el.querySelector('.st').textContent = st; el.querySelector('.ms').innerHTML = ms;
  }
  function renderHealth() {
    if (healthErr) { setHealth('hDev', null, 'Unavailable', esc(healthErr)); return; }
    if (!HEALTH) { setHealth('hDev', false, 'Not linked', 'This device is not linked to a gateway in this tenant.'); return; }
    var d = HEALTH.device || {}, g = HEALTH.deviceGateway || {};
    /* Fuuz keeps status on the gateway link; the device record's own status is often never set */
    var dok = d.statusOk != null ? d.statusOk : HEALTH.statusOk, dAt = d.statusLastUpdatedAt || HEALTH.statusLastUpdatedAt;
    setHealth('hDev', d.active === false ? false : dok, d.active === false ? 'Inactive' : dok === false ? 'Fault' : dok ? 'Healthy' : 'Unknown',
      esc(d.name || C.device) + '<br>' + esc((d.deviceDriver || {}).name || '') + (d.active === false ? '' : ' · active') + (d.statusMessage ? '<br>' + esc(d.statusMessage) : '') + '<br><span style="color:var(--tx3)">checked ' + ago(Date.parse(dAt)) + '</span>');
    var m = HEALTH.deviceMetrics || {}, mk = Object.keys(m).slice(0, 4).map(function (k) { return esc(k) + ': <b>' + esc(fmt(m[k])) + '</b>'; }).join('<br>');
    setHealth('hLink', HEALTH.statusOk, HEALTH.statusOk === false ? 'Fault' : HEALTH.statusOk ? 'Connected' : 'Unknown',
      (HEALTH.statusMessage ? esc(HEALTH.statusMessage) + '<br>' : '') + (mk || SUBS.length + ' subscriptions') + '<br><span style="color:var(--tx3)">checked ' + ago(Date.parse(HEALTH.statusLastUpdatedAt)) + '</span>');
    setHealth('hGw', g.socketActive === false ? false : g.statusOk, g.socketActive ? 'Online' : g.socketActive === false ? 'Offline' : 'Unknown',
      esc(g.name || C.gateway) + (g.applicationVersion ? ' · v' + esc(g.applicationVersion) : '') + (g.statusMessage ? '<br>' + esc(g.statusMessage) : '') + '<br><span style="color:var(--tx3)">socket ' + (g.socketActive ? 'active' : 'inactive') + '</span>');
  }
  function renderStream() {
    var now = Date.now(); while (rateWin.length && rateWin[0] < now - 5000) { rateWin.shift(); }
    var rate = rateWin.length / 5, fresh = lastMsgAt && now - lastMsgAt < 30000;
    if (!S.__rate || now - S.__rate.at >= 1000) { put('__rate', +rate.toFixed(2), now); }
    document.getElementById('lrate').textContent = rate < 10 ? rate.toFixed(1) : Math.round(rate);
    document.getElementById('ldot').className = 'dot ' + (connected && fresh ? 'on' : connected ? '' : lastErr ? 'bad' : '');
    document.getElementById('lstat').textContent = lastErr ? lastErr : connected ? (fresh ? 'streaming · ' + total.toLocaleString() + ' msgs' : 'connected · waiting for data') : 'connecting…';
    setHealth('hStream', lastErr ? false : connected && fresh ? true : null, lastErr ? 'Error' : connected ? (fresh ? 'Streaming' : 'Waiting') : 'Connecting',
      total.toLocaleString() + ' messages · ' + Object.keys(S).filter(function (k) { return C.subs && C.subs[k]; }).length + ' of ' + Object.keys(C.subs || {}).length + ' subscriptions reporting<br><span style="color:var(--tx3)">last message ' + ago(lastMsgAt) + '</span>');
  }

  function card(w, cls) {
    var el = h('div', { class: 'card ' + (cls || '') }, [h('h4', { html: esc(w.label || sub(w.key).label || w.key) + (w.unit && w.type !== 'gauge' ? '<span class="u">' + esc(w.unit) + '</span>' : '') }), h('div', { class: 'body' })]);
    var id = 'w' + Object.keys(W).length; W[id] = { w: w, el: el }; return el;
  }
  function buildSections() {
    (C.sections || []).forEach(function (sec) {
      root.appendChild(h('div', { class: 'sec', text: sec.title }));
      var grid = h('div', { class: 'grid ' + (sec.cols || 'g4') });
      sec.widgets.forEach(function (w) { grid.appendChild(card(w, 'w-' + w.type)); });
      root.appendChild(grid);
    });
  }
  var tbody = null;
  function buildTableShell() {
    root.appendChild(h('div', { class: 'sec', text: 'All subscriptions' }));
    var c = h('div', { class: 'card', style: 'padding:6px 8px' });
    var t = h('table', null, [h('thead', { html: '<tr><th>Subscription</th><th>Value</th><th>Trend</th><th style="text-align:right">Updates</th><th style="text-align:right">Last update</th></tr>' })]);
    tbody = h('tbody'); t.appendChild(tbody); c.appendChild(t); root.appendChild(c);
    buildTable();
  }
  var rowEls = {}, dynCount = 0;
  function buildTable() {
    if (!tbody) { return; }
    var keys = Object.keys(C.subs || {});
    SUBS.forEach(function (s) { var k = String(s.id).split('.').pop(); if (keys.indexOf(k) < 0) { keys.push(k); } });
    /* MTConnect: one row per data item the machine reports */
    Object.keys(S).filter(function (k) { return k.indexOf('v:') === 0; }).sort().forEach(function (k) { if (keys.indexOf(k) < 0) { keys.push(k); } });
    dynCount = Object.keys(S).filter(function (k) { return k.indexOf('v:') === 0; }).length;
    tbody.innerHTML = ''; rowEls = {};
    keys.forEach(function (k) {
      var meta = sub(k), srv = SUBS.filter(function (s) { return String(s.id).split('.').pop() === k; })[0] || {};
      var tr = h('tr', null, [h('td', { html: '<b>' + esc(meta.label || srv.name || k.replace(/^v:/, '')) + '</b><div class="d" style="color:var(--tx3);font-size:11px">' + esc(srv.description || meta.note || srv.name || '') + '</div>' }), h('td', { class: 'v' }), h('td', { class: 'sk' }), h('td', { class: 'n c' }), h('td', { class: 'n a' })]);
      rowEls[k] = tr; tbody.appendChild(tr);
    });
    keys.forEach(function (k) { dirty[k] = 1; });
  }
  function shortVal(k) {
    var s = S[k]; if (!s) { return '—'; }
    var v = s.v, meta = sub(k);
    if (Array.isArray(v)) { return '[' + v.slice(0, 10).map(function (x) { return typeof x === 'boolean' ? (x ? 1 : 0) : x; }).join(', ') + (v.length > 10 ? ', …' : '') + ']'; }
    if (v && typeof v === 'object') { if (Array.isArray(v.values)) { return '[' + v.values.slice(0, 10).join(', ') + (v.values.length > 10 ? ', …' : '') + ']'; } return JSON.stringify(v).slice(0, 120); }
    if (meta.map && meta.map[String(v)]) { return meta.map[String(v)][0] + ' (' + v + ')'; }
    return fmt(v, meta.dp) + (meta.unit ? ' ' + meta.unit : '');
  }

  /* ---------- render loop ---------- */
  function renderWidget(o) {
    var w = o.w, b = o.el.querySelector('.body'), s = S[w.key] || {}, n = s.n, v = s.v;
    var meta = sub(w.key);
    if (w.type === 'gauge') { b.innerHTML = gaugeSvg(w, n); }
    else if (w.type === 'kpi' || w.type === 'counter') {
      var rate = '';
      if (w.type === 'counter' && s.hist && s.hist.length > 1) { var a = s.hist[0], z = s.hist[s.hist.length - 1]; if (z[0] > a[0]) { var r = (z[1] - a[1]) / ((z[0] - a[0]) / 60000); rate = '<span>' + fmt(r, 1) + ' / min</span>'; } }
      b.innerHTML = '<div class="big">' + esc(fmt(v, w.dp != null ? w.dp : meta.dp)) + '<span class="unit">' + esc(w.unit || meta.unit || '') + '</span></div><div class="meta">' + rate + '<span>' + ago(s.at) + '</span></div>';
    } else if (w.type === 'state') {
      var mp = (w.map || meta.map || {})[String(v)] || [v == null ? '—' : String(v), '#64748b'];
      b.innerHTML = '<span class="pill" style="color:' + mp[1] + ';background:' + mp[1] + '1f;border:1px solid ' + mp[1] + '55"><i></i>' + esc(mp[0]) + '</span><div class="meta"><span>' + (v == null ? 'no data' : 'code ' + esc(v)) + '</span><span>' + ago(s.at) + '</span></div>';
    } else if (w.type === 'lamp') {
      var on = v === true || v === 1 || v === '1' || v === 'true' || v === 'TRUE';
      b.innerHTML = '<div class="lamp"><span class="bulb' + (on ? ' on' : '') + '" style="--c:' + (w.color || '#22c55e') + '"></span><div><b>' + esc(v == null ? '—' : on ? (w.on || 'ON') : (w.off || 'OFF')) + '</b><div class="meta"><span>' + ago(s.at) + '</span></div></div></div>';
    } else if (w.type === 'text') {
      b.innerHTML = '<div class="big" style="font-size:22px">' + esc(v == null ? '—' : String(v)) + '</div><div class="meta"><span>' + ago(s.at) + '</span></div>';
    } else if (w.type === 'trend') {
      b.innerHTML = trendSvg(w.series.map(function (x) { return { key: x.key, color: x.color, step: x.step }; }), w) + '<div class="legend">' + w.series.map(function (x, i) { var ss = S[x.key] || {}; return '<span><i style="background:' + (x.color || PALETTE[i % PALETTE.length]) + '"></i>' + esc(x.label || sub(x.key).label || x.key) + ' <b>' + esc(fmt(ss.v, x.dp)) + '</b></span>'; }).join('') + '</div>';
    } else if (w.type === 'bits') {
      var arr = v && !Array.isArray(v) && v.values ? v.values : v;
      b.innerHTML = Array.isArray(arr) ? '<div class="bits">' + w.names.map(function (nm, i) { if (!nm) { return ''; } var on2 = !!arr[i]; return '<div class="bit' + (on2 ? ' on' : '') + ((w.alarm || []).indexOf(nm) >= 0 ? ' alarm' : '') + '" title="' + esc(nm) + '"><i></i>' + esc(nm) + '</div>'; }).join('') + '</div>' : '<div class="empty">waiting for data</div>';
    } else if (w.type === 'uns') {
      var devs = Object.keys(UNS).sort();
      b.innerHTML = devs.length ? '<div class="uns">' + devs.map(function (dn) {
        var d = UNS[dn], ms = Object.keys(d.m).sort().slice(0, w.max || 7);
        return '<div class="dev"><div class="ar">' + esc(d.area) + '</div><div class="dh"><b>' + esc(dn) + '</b><span>' + d.count + ' msgs · ' + ago(d.at) + '</span></div>' + ms.map(function (mn) { var mv = d.m[mn]; return '<div class="kv"><span title="' + esc(mn) + '">' + esc(mn) + '</span><b>' + esc(fmt(mv.v)) + '</b></div>'; }).join('') + '</div>';
      }).join('') + '</div>' : '<div class="empty">waiting for UNS messages</div>';
    } else if (w.type === 'conditions') {
      var cs = Array.isArray(v) ? v : [];
      b.innerHTML = v == null ? '<div class="empty">waiting for the first snapshot</div>' : cs.length ? '<div class="bars">' + cs.map(function (c) { var col = c.level === 'Fault' ? 'var(--bad)' : 'var(--warn)'; return '<div class="kv"><span><b style="color:' + col + '">' + esc(c.level) + '</b> ' + esc(c.type || '') + (c.nativeCode ? ' · ' + esc(c.nativeCode) : '') + '</span><b>' + esc(c.text || c.dataItemId || '') + '</b></div>'; }).join('') + '</div>' : '<span class="pill" style="color:#22c55e;background:#22c55e1f;border:1px solid #22c55e55"><i></i>All conditions normal</span><div class="meta"><span>' + ago(s.at) + '</span></div>';
    } else if (w.type === 'heatmap') { heatmap(w, b, o.el);
    } else if (w.type === 'sparkplug') {
      var src = w.by === 'node' ? SPB.nodes : SPB.types, ks = Object.keys(src).sort(function (x, y) { return src[y] - src[x]; }).slice(0, 10), mx = ks.length ? src[ks[0]] : 1;
      b.innerHTML = ks.length ? '<div class="bars">' + ks.map(function (k) { return '<div class="row"><span title="' + esc(k) + '">' + esc(k) + '</span><div><i style="width:' + (100 * src[k] / mx).toFixed(1) + '%"></i></div><b>' + src[k] + '</b></div>'; }).join('') + '</div>' : '<div class="empty">waiting for Sparkplug messages</div>';
    }
  }
  /* GPU heat map: one row per rack, one cell per GPU (trays left to right, 4 GPUs each) */
  var HMCOL = { temp: [[30, '#1e3a8a'], [45, '#2563eb'], [60, '#03caaf'], [75, '#facc15'], [85, '#f97316'], [92, '#ef4444']], util: [[0, '#1e293b'], [25, '#334155'], [50, '#2563eb'], [80, '#03caaf'], [100, '#22c55e']], power: [[0, '#1e293b'], [300, '#334155'], [700, '#2563eb'], [1000, '#03caaf'], [1200, '#f59e0b']] };
  function hex2(n) { var x = n.toString(16); return x.length < 2 ? '0' + x : x; }
  function mix(c1, c2, f) { var out = '#'; [1, 3, 5].forEach(function (o) { var a = parseInt(c1.slice(o, o + 2), 16), b = parseInt(c2.slice(o, o + 2), 16); out += hex2(Math.round(a + (b - a) * f)); }); return out; }
  function hmColor(scale, v) {
    if (v == null) { return null; }
    var st = HMCOL[scale]; if (v <= st[0][0]) { return st[0][1]; }
    for (var i = 1; i < st.length; i++) { if (v <= st[i][0]) { var a = st[i - 1], b = st[i]; return mix(a[1], b[1], (v - a[0]) / (b[0] - a[0])); } }
    return st[st.length - 1][1];
  }
  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function heatmap(w, b, el) {
    var metric = el.__metric || w.metric || 'temp', H = HM, UNIT = { temp: ' °C', util: ' %', power: ' W' };
    var tabs = '<div class="hmtabs">' + [['temp', 'Temperature °C'], ['util', 'Utilisation %'], ['power', 'Power W']].map(function (x) { return '<button data-m="' + x[0] + '"' + (x[0] === metric ? ' class="on"' : '') + '>' + x[1] + '</button>'; }).join('') + '</div>';
    if (!H) { b.innerHTML = tabs + '<div class="empty">waiting for the first GPU snapshot (edge flow, every ' + (w.every || 5) + ' s)</div>'; bindTabs(b, el, w); return; }
    var racks = w.racks || 4, trays = w.trays || 18, per = w.perTray || 4, n = trays * per, cw = 11, ch = 26, gap = 4, L = 42, T = 18;
    var W2 = L + trays * (per * cw + gap), H2 = T + racks * (ch + 8) + 4;
    var vals = H.gpus[metric] || [], thr = H.gpus.thr || [];
    var s = '<svg class="hm" viewBox="0 0 ' + W2 + ' ' + H2 + '" width="100%">';
    for (var t = 0; t < trays; t++) { if (t % 3 === 0) { s += '<text class="axis" x="' + (L + t * (per * cw + gap) + 2) + '" y="11">ct' + pad2(t + 1) + '</text>'; } }
    for (var r = 0; r < racks; r++) {
      var y = T + r * (ch + 8);
      s += '<text class="axis" x="0" y="' + (y + ch / 2 + 4) + '" style="font-size:11px;fill:var(--tx2)">R' + pad2(r + 1) + '</text>';
      for (var k = 0; k < n; k++) {
        var i = r * n + k, v = vals[i], tray = Math.floor(k / per), x = L + tray * (per * cw + gap) + (k % per) * cw, col = hmColor(metric, v);
        var tip = 'r' + pad2(r + 1) + '-ct' + pad2(tray + 1) + ' GPU ' + (k % per) + ': ' + (v == null ? 'no data (off the bus?)' : fmt(v, 0) + UNIT[metric]) + (thr[i] === 2 ? ' · THERMAL THROTTLE' : thr[i] === 1 ? ' · power capped' : '');
        s += '<rect x="' + x + '" y="' + y + '" width="' + (cw - 1.5) + '" height="' + ch + '" rx="2" fill="' + (col || 'transparent') + '"' + (col ? '' : ' stroke="#ef4444" stroke-dasharray="2 2"') + '><title>' + esc(tip) + '</title></rect>';
        if (thr[i] === 2) { s += '<rect x="' + (x + 1) + '" y="' + (y + 1) + '" width="' + (cw - 3.5) + '" height="' + (ch - 2) + '" rx="2" fill="none" stroke="#fff" stroke-width="1.4"/>'; }
      }
    }
    s += '</svg>';
    var leg = '<div class="legend">' + HMCOL[metric].map(function (x) { return '<span><i style="background:' + x[1] + ';height:10px;width:14px"></i>' + x[0] + '</span>'; }).join('')
      + '<span><i style="background:transparent;outline:1.5px solid #fff;height:10px;width:14px"></i>throttling</span><span><i style="background:transparent;outline:1.5px dashed #ef4444;height:10px;width:14px"></i>no data</span><span>' + ago(H.at) + '</span></div>';
    b.innerHTML = tabs + s + leg; bindTabs(b, el, w);
  }
  function bindTabs(b, el, w) { Array.prototype.forEach.call(b.querySelectorAll('.hmtabs button'), function (bt) { bt.onclick = function () { el.__metric = bt.getAttribute('data-m'); heatmap(w, b, el); }; }); }
  function widgetKeys(w) {
    if (w.type === 'heatmap') { return ['__hm']; } return w.type === 'trend' ? w.series.map(function (x) { return x.key; }) : w.type === 'uns' ? ['__uns'] : w.type === 'sparkplug' ? ['__spb'] : [w.key]; }
  function frame() {
    if (C.kind === 'mtc' && Object.keys(S).filter(function (k) { return k.indexOf('v:') === 0; }).length !== dynCount) { buildTable(); }
    var d = dirty; dirty = {};
    Object.keys(W).forEach(function (id) {
      var o = W[id], ks = widgetKeys(o.w), hit = ks.some(function (k) { return d[k]; });
      if (hit || o.w.type === 'trend' || o.w.type === 'counter') { renderWidget(o); if (hit && o.w.type !== 'trend') { flash(o.el); } }
    });
    Object.keys(rowEls).forEach(function (k) {
      var tr = rowEls[k], s = S[k];
      if (d[k]) { tr.children[1].textContent = shortVal(k); tr.children[2].innerHTML = spark(k); tr.children[3].textContent = s ? s.count.toLocaleString() : '0'; if (s) { tr.classList.remove('flash'); void tr.offsetWidth; tr.classList.add('flash'); } }
      tr.children[4].textContent = s ? ago(s.at) : 'never';
    });
    renderStream();
  }

  /* auto-height: grow the hosting iframe to fit the page */
  /* The markdown host strips the iframe's style attribute and shrink-wraps it, so size the frame and its two
     wrappers (div.markdown-body, p) to the full width of the form control, then match the page's height. */
  function fit() {
    try {
      var fe = window.frameElement; if (!fe) { return; }
      if (!fe.__sized) {
        fe.__sized = true;
        fe.style.width = '100%'; fe.style.border = '0'; fe.style.display = 'block';
        var p = fe.parentElement;
        for (var i = 0; i < 2 && p; i++) { p.style.width = '100%'; p.style.flex = '1 1 auto'; p.style.margin = '0'; p = p.parentElement; }
      }
      var hgt = document.documentElement.scrollHeight;
      if (Math.abs(fe.offsetHeight - hgt) > 4) { fe.style.height = hgt + 'px'; }
    } catch (e) { /* cross-origin */ }
  }

  buildHeader(); buildHealth(); buildSections(); buildTableShell();
  root.appendChild(h('div', { class: 'foot', html: '<span>Binding ' + streams().map(function (st) { return esc(bindingKey(st)); }).join(' · ') + '</span><span>Fuuz native device subscription · ' + esc(C.device) + ' on ' + esc(C.gateway) + '</span>' }));
  Object.keys(W).forEach(function (id) { renderWidget(W[id]); });
  /* starting values read through the gateway when the page was rendered (flow `seed` node); not counted as updates */
  (function () {
    var seed = window.__SEED__ || {}, t = Date.now();
    Object.keys(seed).forEach(function (k) {
      var raw0 = seed[k];
      if (raw0 && typeof raw0 === 'object') { var arr = raw0.registerValues || raw0.discreteInputs || raw0.coils; if (Array.isArray(arr)) { raw0 = { values: arr }; } }
      var v = unwrap(raw0);
      if (v && typeof v === 'object' && !Array.isArray(v) && 'value' in v) { v = v.value; }
      put(k, v, t); derive(k, raw0 && raw0.values ? raw0 : v, t); S[k].count = 0;
    });
  })();
  connect(); loadHealth();
  setInterval(loadHealth, 15000);
  setInterval(frame, 500);
  setInterval(fit, 700); fit();
})();
