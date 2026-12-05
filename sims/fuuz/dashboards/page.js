/* page.js: the live device dashboard that runs inside a Fuuz screen.
 *
 * The screen is native (canvas): a Form runs the `simsDeviceDashboard` System flow, which returns this page
 * as the srcdoc of an iframe inside a DisplayText element. The page makes no API calls of its own: every value
 * reaches it through native screen elements that the screen's inline web flows and forms fill (build.mjs):
 *   - live values: one inline web flow per stream (Device Subscription -> Set Field Value) writes each message
 *     into the hidden field simsFeed;
 *   - device health: the health form (simsDeviceDashboard {health}), reloaded every 15 s by an inline flow -> simsHealth;
 *   - starting values: the seed form (simsDeviceDashboard {seedOnly}) -> simsSeed;
 *   - AMR: the native mission request form; its inline flow writes the fleet manager's answer -> simsAmrReply.
 * The srcdoc is same-origin, so the page watches those fields in the screen's DOM by their data-data-path.
 * window.__DASH__ is the device's layout (devices.mjs), window.__THEME__ the viewer's theme.
 * Plain DOM + SVG, no libraries, so it renders on a plant network with no internet access.
 */
(function () {
  'use strict';
  var C = window.__DASH__ || {};
  var P = {}; try { P = parent; } catch (e) { P = {}; }

  /* theme */
  var mode = String(window.__THEME__ || '').toLowerCase();
  if (mode !== 'light' && mode !== 'dark') { try { mode = String(JSON.parse(P.localStorage.getItem('settings') || '{}').ThemeMode || '').toLowerCase(); } catch (e) { mode = ''; } }
  document.documentElement.setAttribute('data-theme', mode === 'dark' ? 'dark' : 'light');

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
  var ICONS = {
    plc: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 8h2M7 12h2M7 16h2M12 8h5M12 12h5M12 16h5"/>',
    opcua: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4M5 5l3 3M16 16l3 3M19 5l-3 3M8 16l-3 3"/>',
    robot: '<path d="M5 20h8M9 20v-5l5-5M14 10l3-3 2 2-3 3M7 15h4"/><circle cx="9" cy="15" r="2"/>',
    mqtt: '<path d="M4 11a8 8 0 0 1 8 8M4 6a13 13 0 0 1 13 13M5 18h.01"/>',
    mes: '<path d="M4 19V9l8-5 8 5v10M9 19v-6h6v6"/>',
    cnc: '<path d="M4 20h16M6 20V8h12v12M9 8V4h6v4M10 13h4"/>',
    amr: '<rect x="4" y="8" width="16" height="9" rx="2"/><circle cx="8" cy="19" r="1.6"/><circle cx="16" cy="19" r="1.6"/><path d="M12 8V4M9 4h6"/>',
    gpu: '<rect x="3" y="6" width="18" height="12" rx="2"/><rect x="7" y="9" width="6" height="6"/><path d="M16 9h2M16 12h2M16 15h2M6 3v3M10 3v3M14 3v3M18 3v3M6 18v3M10 18v3M14 18v3M18 18v3"/>',
    ok: '<path d="M5 12l5 5 9-10"/>', bad: '<path d="M6 6l12 12M18 6L6 18"/>', unk: '<path d="M12 8v5M12 16h.01"/><circle cx="12" cy="12" r="9"/>'
  };
  function icon(n) { return '<svg viewBox="0 0 24 24">' + (ICONS[n] || ICONS.unk) + '</svg>'; }
  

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
  /* Open Protocol (torque controllers) through Fuuz's standard TCP Socket driver: the results subscription carries each
     received chunk as base64 text. opResult turns a chunk holding a MID 0061 (last tightening, rev 1) into the fields the
     result is flattened into, { skip: true } for a chunk of other MIDs (start ack, subscribe ack, keep-alive), and null for
     anything that is not Open Protocol. ES5, no atob (the flow sandbox has none); same table as the simulator's codec (conformance/openprotocol checks it). */
  var OP_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var OP_0061 = [['01', 'cellId', 4], ['02', 'channelId', 2], ['03', 'controllerName', 25, 'a'], ['04', 'vin', 25, 'a'], ['05', 'jobId', 2],
    ['06', 'pset', 3], ['07', 'batchSize', 4], ['08', 'batchCounter', 4], ['09', 'tighteningStatus', 1], ['10', 'torqueStatus', 1],
    ['11', 'angleStatus', 1], ['12', 'torqueMin', 6, 't'], ['13', 'torqueMax', 6, 't'], ['14', 'torqueTarget', 6, 't'], ['15', 'torque', 6, 't'],
    ['16', 'angleMin', 5], ['17', 'angleMax', 5], ['18', 'angleTarget', 5], ['19', 'angle', 5], ['20', 'timestamp', 19, 'a'],
    ['21', 'psetChangedAt', 19, 'a'], ['22', 'batchStatus', 1], ['23', 'tighteningId', 10]];
  function opB64(s) {
    if (s.length % 4 || !/^[A-Za-z0-9+\/]+={0,2}$/.test(s)) { return null; }
    var o = '', acc = 0, bits = 0, i, c;
    for (i = 0; i < s.length; i++) {
      c = s.charAt(i); if (c === '=') { break; }
      acc = acc * 64 + OP_B64.indexOf(c); bits += 6;
      if (bits >= 8) { bits -= 8; var d = Math.pow(2, bits); o += String.fromCharCode(Math.floor(acc / d) % 256); acc = acc % d; }
    }
    return o;
  }
  function opFrames(s) {
    var t = /^\d{8}/.test(s) ? s : opB64(s);
    if (t === null || !/^[\r\n]*\d{8}/.test(t)) { return null; }
    var parts = t.split('\u0000'), out = [], i, f;
    for (i = 0; i < parts.length; i++) { f = parts[i].replace(/^[\r\n]+/, ''); if (f.length >= 20 && /^\d{8}/.test(f)) { out.push(f); } }
    return out.length ? out : null;
  }
  function op0061(d) {
    var r = { mid: '0061' }, p = 0, i, x, raw;
    for (i = 0; i < OP_0061.length; i++) {
      x = OP_0061[i]; if (d.substr(p, 2) !== x[0]) { return null; }
      raw = d.substr(p + 2, x[2]);
      r[x[1]] = x[3] === 'a' ? raw.replace(/\s+$/, '') : x[3] === 't' ? +raw / 100 : +raw;
      p += 2 + x[2];
    }
    var lim = ['Low', 'OK', 'High'];
    r.ok = r.tighteningStatus === 1; r.status = r.ok ? 'OK' : 'NOK';
    r.torqueResult = lim[r.torqueStatus] || '' + r.torqueStatus; r.angleResult = lim[r.angleStatus] || '' + r.angleStatus;
    r.batch = ['NOK', 'OK', 'Not used'][r.batchStatus] || '' + r.batchStatus;
    return r;
  }
  function opResult(s) {
    var fr = typeof s === 'string' ? opFrames(s) : null, i, r;
    if (!fr) { return null; }
    for (i = fr.length - 1; i >= 0; i--) { if (fr[i].substr(4, 4) === '0061') { r = op0061(fr[i].substr(20)); if (r) { return r; } } }
    return { skip: true };
  }
  /* a value the gateway hands over as text (a register block as "[1200,…]", "true", "42") decodes like the Native
     tab's decoder (native/decode.js parse) does, so both tabs show the same values */
  function parseText(v) {
    if (typeof v !== 'string') { return v; }
    var s = v.trim();
    if (s === 'true') { return true; }
    if (s === 'false') { return false; }
    if (s.charAt(0) === '{' || s.charAt(0) === '[') { try { return JSON.parse(s); } catch (e) { return v; } }
    var n = num(s); return n == null ? v : n;
  }
  function unwrap(v) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('parsedValue' in v || 'values' in v || 'message' in v) { return v; }
      if ('value' in v) { return parseText(v.value); }
      if ('tagValue' in v) { return parseText(v.tagValue); }
    }
    return v;
  }
  /* a value for a key-value row: never an empty string (an empty cell collapses the row) */
  function kv(v, dp) { var s = fmt(v, dp); return s === '' ? '—' : s; }
  /* a long key (imm-03/InjectionUnit_1/TemperatureZone_1/Actual) may break after each '/' instead of overflowing */
  function breakAtSlash(k) { return esc(k).split('/').join('/<wbr>'); }
  /* Derived keys: words / float pairs / bits pulled out of register blocks (devices.mjs `derive`). */
  function derive(key, v, t) {
    var ds = (C.derive || {})[key]; if (!ds) { return; }
    var arr = v && !Array.isArray(v) && v.values ? v.values : v;
    /* a single word (an OPC UA UInt16 alarm word, say) decodes like a one-register block */
    if (arr && typeof arr === 'object' && !Array.isArray(arr) && 'value' in arr) { arr = parseText(arr.value); }
    if (typeof arr === 'number') { arr = [arr]; }
    if (!Array.isArray(arr)) { return; }
    ds.forEach(function (d) {
      var x;
      /* 32-bit pairs. Defaults kept: float low word first (CDAB), u32 high word first; d.order 'abcd' | 'cdab' overrides */
      if (d.float || d.i32 || (d.u32 && d.order)) {
        var cd = d.order ? d.order === 'cdab' : !!d.float, w0 = arr[d.i] & 0xFFFF, w1 = arr[d.i + 1] & 0xFFFF;
        var b = new DataView(new ArrayBuffer(4)); b.setUint16(0, cd ? w1 : w0); b.setUint16(2, cd ? w0 : w1);
        x = d.float ? b.getFloat32(0) : d.i32 ? b.getInt32(0) : b.getUint32(0);
        if (d.scale) { x = +(x * d.scale).toFixed(4); }
      }
      else if (d.bit != null) { x = !!arr[d.bit]; }
      else if (d.u32) { x = (arr[d.i] & 0xFFFF) * 65536 + (arr[d.i + 1] & 0xFFFF); }
      else if (d.bits) { x = []; for (var bi = 0; bi < d.bits; bi++) { x.push(!!(((arr[d.i] & 0xFFFF) >> bi) & 1)); } }
      else { x = arr[d.i]; if (d.invalid != null && (x & 0xFFFF) === d.invalid) { x = null; } else { if (d.signed && x > 32767) { x -= 65536; } if (d.scale) { x = +(x * d.scale).toFixed(4); } } }
      if (d.map) { x = d.map[String(x)] != null ? d.map[String(x)] : x; }
      /* noneIf: when these words are all zero the record is empty (e.g. no active alarm) */
      if (d.noneIf && d.noneIf.every(function (i) { return !arr[i]; })) { x = d.none != null ? d.none : null; }
      put(d.key, x, t);
    });
  }
  /* UNS + Sparkplug: topic trees. */
  var UNS = {}, SPB = { types: {}, nodes: {} }, OBS = [];
  function ingestMqtt(key, v, t) {
    if (!v || !v.topic) { return; }
    if (key === (C.uns || {}).key) {
      var parts = String(v.topic).split('/'), base = (C.uns.prefix || 'acme/detroit').split('/').length;
      var area = parts[base] || '?', dev = parts[base + 1] || '?', metric = parts.slice(base + 2).join('/') || '(value)';
      var pv = v.parsedValue; var val = pv && typeof pv === 'object' && 'value' in pv ? pv.value : pv;
      var d = UNS[dev] || (UNS[dev] = { area: area, m: {}, count: 0, at: 0 });
      d.m[metric] = { v: val, q: pv && pv.quality, at: t }; d.count++; d.at = t;
      dirty.__uns = 1;
      /* every topic is also a key widgets can bind to: "uns:<area>/<device>/<metric>" */
      put('uns:' + parts.slice(base).join('/'), val, t);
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
    if (Array.isArray(s.observations)) { OBS = s.observations; dirty.__tree = 1; }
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
  /* i3X: the edge flow posts { values: { "<alias>.<attribute>": v }, quality: { alias: q }, status } every poll */
  var I3X = {};
  function ingestI3x(m, t) {
    var s = m && m.body && typeof m.body === 'object' ? m.body : m;
    if (!s || typeof s !== 'object') { return; }
    var vals = s.values || {};
    Object.keys(vals).forEach(function (k) { put(k, vals[k], t); I3X[k] = 1; });
    var ql = s.quality || {};
    Object.keys(ql).forEach(function (a) { put('q:' + a, ql[a], t); });
    var n = Object.keys(vals).length, bad = Object.keys(ql).filter(function (a) { return ql[a] !== 'Good'; });
    put((C.streams && C.streams[0] && C.streams[0].subKey) || 'snapshot', s.status === 'ok' ? n + ' values · ' + (bad.length ? bad.length + ' not Good' : 'all Good') : (s.status || 'no data'), t);
    dirty.__tree = 1;
  }
  /* ---------- AMR fleet (kind 'amr'): VDA 5050 per robot + the fleet manager's topics ---------- */
  var AMR = { robots: {}, kpi: null, missions: null, events: [], status: null, sel: null };
  var AMR_TONE = { MOVING: 'ok', IDLE: 'idle', PARKING: 'idle', WAITING: 'warning', PAUSED: 'warning', OBSTACLE: 'warning', PICKING: 'info', DROPPING: 'info',
    TO_CHARGER: 'setup', CHARGING: 'setup', ESTOP: 'stopped', LOST: 'error', FAULT: 'error', OFFLINE: 'offline' };
  var AMR_ORDER = ['MOVING', 'PICKING', 'DROPPING', 'WAITING', 'TO_CHARGER', 'CHARGING', 'PARKING', 'IDLE', 'PAUSED', 'OBSTACLE', 'ESTOP', 'LOST', 'FAULT', 'OFFLINE'];
  function amrRobot(serial) {
    var r = AMR.robots[serial];
    if (!r) {
      var def = ((C.amr || {}).robots || []).filter(function (x) { return x.serial === serial; })[0] || { serial: serial, type: 'cart', length: 1.2, width: 0.8 };
      r = AMR.robots[serial] = { def: def, state: null, pos: null, v: 0, conn: null, fs: null, at: 0, rot: null };
    }
    return r;
  }
  function amrPayload(v) {
    var pv = v && v.parsedValue;
    if (pv && typeof pv === 'object') { return pv; }
    if (v && typeof v.message === 'string') { try { return JSON.parse(v.message); } catch (e) { return null; } }
    return v && typeof v === 'object' && !v.topic ? v : null;
  }
  function amrStateOf(r) {
    if (!r) { return 'OFFLINE'; }
    if (r.conn && r.conn !== 'ONLINE') { return 'OFFLINE'; }
    var s = r.state, inf = (s && s.information) || [];
    for (var i = 0; i < inf.length; i++) { if (inf[i].infoType === 'robotState') { return inf[i].infoDescription; } }
    return s ? (s.driving ? 'MOVING' : 'IDLE') : r.pos ? 'IDLE' : 'OFFLINE';
  }
  function amrInfo(r, type) {
    var inf = (r && r.state && r.state.information) || []; for (var i = 0; i < inf.length; i++) { if (inf[i].infoType === type) { return inf[i].infoDescription; } }
    /* no mission in the robot's state yet (state comes every few seconds, the missions topic sooner after an assignment):
       the fleet manager's active list names the robot, in the same "<id> <name>: stop n/m A > B" form */
    if (type === 'mission' && r && AMR.missions) {
      var m = (AMR.missions.active || []).filter(function (x) { return x.robot === r.def.serial; })[0];
      if (m) { var st = m.stops || [m.from, m.to]; return m.id + ' ' + (m.name || '') + ': stop ' + ((m.leg || 0) + 1) + '/' + st.length + ' ' + st.join(' > '); }
    }
    return '';
  }
  function ingestAmr(key, v, t) {
    var topic = String((v && v.topic) || ''), j = amrPayload(v);
    put(key, topic || '(message)', t);
    if (!j) { return; }
    var fp = (C.amr || {}).fleetPrefix || 'acme/columbus-dc/fleet';
    if (topic.indexOf(fp + '/') === 0) {
      var sub = topic.slice(fp.length + 1);
      if (sub === 'kpi') {
        AMR.kpi = j; AMR.kpiAt = t;
        Object.keys(j).forEach(function (f) { if (typeof j[f] === 'number') { put('k:' + f, j[f], t); } });
      } else if (sub === 'missions') { AMR.missions = j; AMR.missionsAt = t; }
      else if (sub === 'events') { AMR.events.unshift(j); if (AMR.events.length > 40) { AMR.events.pop(); } }
      else if (sub === 'status') { AMR.status = j; }
      dirty.__amr = 1; return;
    }
    var p = topic.split('/');   /* <interfaceName>/<majorVersion>/<manufacturer>/<serialNumber>/<topic> */
    if (p.length < 5) { return; }
    var r = amrRobot(p[3]), kind = p[4];
    if (kind === 'state') {
      r.state = j; r.at = t; if (j.agvPosition) { r.pos = j.agvPosition; } if (j.velocity) { r.v = j.velocity.vx; }
      if (j.batteryState) { put('r:' + p[3] + ':battery', j.batteryState.batteryCharge, t); }
    } else if (kind === 'visualization') { if (j.agvPosition) { r.pos = j.agvPosition; r.at = t; } if (j.velocity) { r.v = j.velocity.vx; } }
    else if (kind === 'connection') { r.conn = j.connectionState; }
    else if (kind === 'factsheet') { r.fs = j; }
    dirty.__amr = 1;
  }

  /* the live map: static site layer built once, robots as persistent groups moved by CSS transitions */
  var MAP_SC = 10, MAP_M = 22;
  function mx(x) { return MAP_M + x * MAP_SC; }
  function my(y) { return MAP_M + ((C.amr.site.height || 64) - y) * MAP_SC; }
  function amrColor(state) { return K.chartTheme().status[AMR_TONE[state] || 'neutral']; }
  function amrStatic(site) {
    var W = site.width * MAP_SC + 2 * MAP_M, H = site.height * MAP_SC + 2 * MAP_M, s = '', byId = {};
    site.nodes.forEach(function (n) { byId[n.id] = n; });
    s += '<defs><pattern id="amrHatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" class="amr-rack-bg"/><line x1="0" y1="0" x2="0" y2="6" class="amr-rack-ln"/></pattern></defs>';
    s += '<rect x="' + (MAP_M - 8) + '" y="' + (MAP_M - 8) + '" width="' + (W - 2 * MAP_M + 16) + '" height="' + (H - 2 * MAP_M + 16) + '" rx="6" class="amr-floor"/>';
    for (var gx = 0; gx <= site.width; gx += 10) { s += '<line x1="' + mx(gx) + '" x2="' + mx(gx) + '" y1="' + my(0) + '" y2="' + my(site.height) + '" class="amr-grid"/>'; }
    for (var gy = 0; gy <= site.height; gy += 8) { s += '<line y1="' + my(gy) + '" y2="' + my(gy) + '" x1="' + mx(0) + '" x2="' + mx(site.width) + '" class="amr-grid"/>'; }
    /* station boxes, so a zone's name goes in a corner none of them covers */
    var boxes = site.stations.map(function (st) { var bw = st.kind === 'charger' ? 26 + 4 + st.id.length * 5.5 : 34, bx = st.kind === 'charger' ? mx(st.x) - 6 : mx(st.x) - 17; return [bx, my(st.y) - 11, bx + bw, my(st.y) + 11]; });
    var zl = '';
    site.zones.forEach(function (z) {
      s += '<rect x="' + mx(z.x) + '" y="' + my(z.y + z.h) + '" width="' + z.w * MAP_SC + '" height="' + z.h * MAP_SC + '" rx="3" class="amr-z amr-z-' + z.kind + '"' + (z.kind === 'rack' ? ' fill="url(#amrHatch)"' : '') + '/>';
      if (z.kind === 'rack' && !/[AE]$/.test(z.name)) { return; }
      /* zone name inside: first the side away from the wall its stations sit on, then any corner clear of the stations */
      var txt = z.kind === 'rack' ? 'Storage racks' : z.name, tw = txt.length * 6.3, x0 = mx(z.x) + 4, x1 = mx(z.x + z.w) - 4 - tw, top = my(z.y + z.h) + 11, bot = my(z.y) - 4;
      var north = z.y + z.h >= site.height - 0.5, cand = north ? [[x0, bot], [x1, bot], [x0, top], [x1, top]] : [[x0, top], [x1, top], [x0, bot], [x1, bot]];
      var pick = cand.filter(function (c) { return !boxes.some(function (q) { return c[0] < q[2] && c[0] + tw > q[0] && c[1] - 9 < q[3] && c[1] + 1 > q[1]; }); })[0] || cand[0];
      zl += '<text x="' + pick[0].toFixed(1) + '" y="' + pick[1] + '" class="amr-zl">' + esc(txt) + '</text>';
    });
    site.edges.forEach(function (e) {
      var a = byId[e.a], b = byId[e.b], spur = a.s || b.s;
      s += '<line x1="' + mx(a.x) + '" y1="' + my(a.y) + '" x2="' + mx(b.x) + '" y2="' + my(b.y) + '" class="' + (spur ? 'amr-spur' : 'amr-aisle') + '"/>';
    });
    site.edges.forEach(function (e) {
      var a = byId[e.a], b = byId[e.b];
      if (!a.s && !b.s) { s += '<line x1="' + mx(a.x) + '" y1="' + my(a.y) + '" x2="' + mx(b.x) + '" y2="' + my(b.y) + '" class="amr-lane"/>'; }
    });
    site.nodes.forEach(function (n) { if (!n.s) { s += '<circle cx="' + mx(n.x) + '" cy="' + my(n.y) + '" r="2" class="amr-node"><title>' + esc(n.id) + '</title></circle>'; } });
    s += zl;
    site.stations.forEach(function (st) {
      var w = 34, h = 22, x = mx(st.x) - w / 2, y = my(st.y) - h / 2;
      if (st.kind === 'charger') { w = 26; x = mx(st.x) - 6; }
      s += '<g class="amr-st amr-st-' + st.kind + '" id="st-' + esc(st.id) + '"><rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="4"/>'
        + (st.kind === 'charger' ? '<path d="M' + (x + 9) + ' ' + (y + 4) + 'l-4 8h5l-3 7 8-10h-5l3-5z" class="amr-bolt"/>' : '')
        + '<text x="' + (st.kind === 'charger' ? x + w + 4 : x + w / 2) + '" y="' + (y + h / 2 + 3.5) + '"' + (st.kind === 'charger' ? '' : ' text-anchor="middle"') + '>' + esc(st.id) + '</text><title>' + esc(st.name) + '</title></g>';
    });
    s += '<g id="amrBlocked"></g><g id="amrPaths"></g><g id="amrBots"></g>';
    return '<svg class="amr-map" viewBox="-12 -12 ' + (W + 24) + ' ' + (H + 24) + '" preserveAspectRatio="xMidYMid meet">' + s + '</svg>';
  }
  function amrBotSvg(r) {
    var d = r.def, L = Math.max(2.2, d.length * 1.9) * MAP_SC, Wd = Math.max(1.6, d.width * 1.9) * MAP_SC, s = '<g class="amr-rot">';
    if (d.type === 'tugger') {
      for (var c = 0; c < 3; c++) { s += '<rect class="amr-cart" data-i="' + c + '" data-l="' + L.toFixed(1) + '" x="' + (-L / 2 - (c + 1) * (L * 0.62)) + '" y="' + (-Wd / 2 + 1.5) + '" width="' + (L * 0.52) + '" height="' + (Wd - 3) + '" rx="2"/>'; }
    }
    s += '<rect class="amr-body" x="' + (-L / 2) + '" y="' + (-Wd / 2) + '" width="' + L + '" height="' + Wd + '" rx="' + (d.type === 'cart' ? Wd / 2.4 : 3) + '"/>';
    s += '<rect class="amr-load" x="' + (-L / 2 + 3) + '" y="' + (-Wd / 2 + 3) + '" width="' + (L - 9) + '" height="' + (Wd - 6) + '" rx="2"/>';
    s += '<path class="amr-nose" d="M' + (L / 2 - 1) + ' 0l-6 -4.5v9z"/></g>';
    s += '<g class="amr-tag"><rect class="amr-tagbg" x="-21" y="' + (-Wd / 2 - 20) + '" width="42" height="14" rx="7"/><text class="amr-tagtx" x="0" y="' + (-Wd / 2 - 9.5) + '" text-anchor="middle"></text>'
      + '<rect class="amr-bat-bg" x="-14" y="' + (Wd / 2 + 5) + '" width="28" height="4" rx="2"/><rect class="amr-bat" x="-14" y="' + (Wd / 2 + 5) + '" width="28" height="4" rx="2"/>'
      + '<circle class="amr-err" cx="17" cy="' + (-Wd / 2 - 13) + '" r="6"/><text class="amr-errtx" x="17" y="' + (-Wd / 2 - 9.5) + '" text-anchor="middle">!</text></g><title></title>';
    return s;
  }
  function amrMap(w, b, el) {
    var site = (C.amr || {}).site;
    if (!site) { b.innerHTML = '<div class="fz-empty">No site map in the layout</div>'; return; }
    var theme = document.documentElement.getAttribute('data-theme');
    if (!el.__amr || el.__amr.theme !== theme) {
      b.innerHTML = '<div class="amr-wrap"><div class="amr-mapbox">' + amrStatic(site) + '</div><div class="amr-side"></div></div><div class="fz-legend amr-legend"></div>';
      el.__amr = { theme: theme, bots: {}, svg: b.querySelector('svg'), side: b.querySelector('.amr-side'), legend: b.querySelector('.amr-legend') };
      el.__amr.svg.addEventListener('click', function (ev) { var g = ev.target.closest ? ev.target.closest('.amr-bot') : null; if (g) { AMR.sel = g.getAttribute('data-serial'); dirty.__amr = 1; frame(); } });
    }
    var M = el.__amr, botsG = M.svg.querySelector('#amrBots'), paths = '', counts = {};
    var serials = Object.keys(AMR.robots).sort();
    if (!AMR.sel && serials.length) { AMR.sel = serials[0]; }
    serials.forEach(function (sn) {
      var r = AMR.robots[sn], st = amrStateOf(r), col = amrColor(st);
      counts[st] = (counts[st] || 0) + 1;
      if (!r.pos) { return; }
      var g = M.bots[sn];
      if (!g) {
        g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        g.setAttribute('class', 'amr-bot'); g.setAttribute('data-serial', sn); g.innerHTML = amrBotSvg(r);
        g.style.transition = 'none';
        botsG.appendChild(g); M.bots[sn] = g;
        g.querySelector('.amr-tagtx').textContent = sn;
        /* the tag fits its serial (TUG-01 is wider than PM-01) */
        var tl = 6.2 * sn.length; try { tl = g.querySelector('.amr-tagtx').getComputedTextLength() || tl; } catch (e) { /* not laid out yet */ }
        var tb = g.querySelector('.amr-tagbg'); tb.setAttribute('width', (tl + 12).toFixed(1)); tb.setAttribute('x', (-(tl + 12) / 2).toFixed(1));
        setTimeout(function () { g.style.transition = ''; }, 50);
      }
      var deg = -(r.pos.theta || 0) * 180 / Math.PI;
      if (r.rot == null) { r.rot = deg; } else { var dd = ((deg - r.rot) % 360 + 540) % 360 - 180; r.rot += dd; }
      /* on the floor: a position off the map (localization lost, a bad message) is drawn at the map's edge */
      var px = Math.max(0, Math.min(site.width, +r.pos.x || 0)), py = Math.max(0, Math.min(site.height, +r.pos.y || 0));
      g.style.transform = 'translate(' + mx(px).toFixed(1) + 'px,' + my(py).toFixed(1) + 'px)';
      g.querySelector('.amr-rot').style.transform = 'rotate(' + r.rot.toFixed(1) + 'deg)';
      g.querySelector('.amr-body').style.fill = col;
      g.setAttribute('data-sel', AMR.sel === sn ? '1' : '0');
      var mine = isMine(amrInfo(r, 'mission').split(' ')[0]); g.setAttribute('data-mine', mine ? '1' : '0');
      var s = r.state || {}, bs = s.batteryState || {}, bat = bs.batteryCharge, loads = (s.loads || []).length, errs = s.errors || [];
      g.querySelector('.amr-load').style.display = loads && r.def.type !== 'tugger' ? '' : 'none';
      /* a tugger leaving a north-wall station trails its carts towards the wall: close the train up (down to half spacing)
         and leave out the carts that still don't fit on the floor (the tooltip and the table still list every load) */
      var carts = g.querySelectorAll('.amr-cart');
      if (carts.length) {
        var th = r.pos.theta || 0, bx = -Math.cos(th), by = -Math.sin(th), room = Infinity, CL = +carts[0].getAttribute('data-l');
        if (bx < -1e-6) { room = Math.min(room, (px + 0.8) / -bx); } if (bx > 1e-6) { room = Math.min(room, (site.width + 0.8 - px) / bx); }
        if (by < -1e-6) { room = Math.min(room, (py + 0.8) / -by); } if (by > 1e-6) { room = Math.min(room, (site.height + 0.8 - py) / by); }
        var avail = room * MAP_SC - CL / 2, need = Math.max(1, Math.min(3, loads)) * 0.62 * CL, kk = Math.max(0.5, Math.min(1, avail / need));
        var fit = Math.max(0, Math.floor(avail / (0.62 * CL * kk) + 0.05));
        Array.prototype.forEach.call(carts, function (c) { var ci = +c.getAttribute('data-i'); c.style.display = ci < loads && ci < fit ? '' : 'none'; c.setAttribute('x', (-CL / 2 - (ci + 1) * CL * 0.62 * kk).toFixed(1)); c.setAttribute('width', (CL * 0.52 * kk).toFixed(1)); });
      }
      var bw = bat == null ? 0 : Math.max(1, 28 * bat / 100), bt = bat == null ? 'neutral' : bat < 20 ? 'error' : bat < 35 ? 'warning' : 'ok';
      var br = g.querySelector('.amr-bat'); br.setAttribute('width', bw.toFixed(1)); br.style.fill = bs.charging ? K.chartTheme().status.setup : K.chartTheme().status[bt];
      var fatal = errs.some(function (e) { return e.errorLevel === 'FATAL'; });
      g.querySelector('.amr-err').style.display = errs.length ? '' : 'none'; g.querySelector('.amr-errtx').style.display = errs.length ? '' : 'none';
      g.querySelector('.amr-err').style.fill = K.chartTheme().status[fatal ? 'error' : 'warning'];
      g.querySelector('title').textContent = sn + ' · ' + (r.def.manufacturer || '') + ' ' + (r.def.model || '') + '\n' + st + (bat != null ? ' · battery ' + fmt(bat, 0) + ' %' + (bs.charging ? ' (charging)' : '') : '')
        + (amrInfo(r, 'mission') ? '\n' + amrInfo(r, 'mission') : '') + (errs.length ? '\n' + errs.map(function (e) { return e.errorLevel + ' ' + e.errorType + ': ' + e.errorDescription; }).join('\n') : '');
      /* planned path: from the robot through the order's remaining nodes */
      var ns = (s.nodeStates || []).filter(function (n) { return n.nodePosition; });
      if (ns.length && st !== 'OFFLINE') {
        var pts = [[mx(r.pos.x), my(r.pos.y)]].concat(ns.map(function (n) { return [mx(n.nodePosition.x), my(n.nodePosition.y)]; }));
        var last = pts[pts.length - 1];
        paths += '<polyline points="' + pts.map(function (q) { return q[0].toFixed(1) + ',' + q[1].toFixed(1); }).join(' ') + '" class="amr-path' + (AMR.sel === sn ? ' sel' : '') + (mine ? ' mine' : '') + '" style="stroke:' + (mine ? 'var(--mes-primary)' : col) + '"/>'
          + '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="7" class="amr-dest" style="stroke:' + col + '"/>';
      }
    });
    M.svg.querySelector('#amrPaths').innerHTML = paths;
    /* closed aisles and charger states from the fleet manager */
    var k = AMR.kpi || {}, bl = '', byId = {};
    site.nodes.forEach(function (n) { byId[n.id] = n; });
    (k.blockedAisles || []).forEach(function (ba) {
      var e = site.edges.filter(function (x) { return x.id === ba.edgeId; })[0]; if (!e) { return; }
      var a = byId[e.a], z = byId[e.b], cx = (mx(a.x) + mx(z.x)) / 2, cy = (my(a.y) + my(z.y)) / 2;
      bl += '<line x1="' + mx(a.x) + '" y1="' + my(a.y) + '" x2="' + mx(z.x) + '" y2="' + my(z.y) + '" class="amr-blocked"/><g class="amr-blk"><circle cx="' + cx + '" cy="' + cy + '" r="8"/><path d="M' + (cx - 3.5) + ' ' + (cy - 3.5) + 'l7 7M' + (cx + 3.5) + ' ' + (cy - 3.5) + 'l-7 7"/></g><title>' + esc('Aisle closed: ' + ba.reason) + '</title>';
    });
    M.svg.querySelector('#amrBlocked').innerHTML = bl;
    (k.chargers || []).forEach(function (c) { var g = M.svg.querySelector('#st-' + c.id); if (g) { g.setAttribute('data-state', c.state); } });
    /* legend: states with counts */
    M.legend.innerHTML = AMR_ORDER.filter(function (x) { return counts[x]; }).map(function (x) { return K.pill(K.humanize(x), { tone: AMR_TONE[x], dot: true, size: 'sm', count: counts[x] }); }).join('')
      + '<span>' + (Object.keys(AMR.robots).length ? serials.length + ' robots · click a robot for details' : 'Waiting for VDA 5050 messages') + '</span>';
    amrSide(M.side);
  }
  function amrBar(v, tone) { return '<div class="amr-barbox"><i style="width:' + Math.max(0, Math.min(100, v || 0)).toFixed(0) + '%;background:var(--mes-status-' + tone + '-graphic)"></i></div>'; }
  function amrSide(el) {
    var r = AMR.robots[AMR.sel];
    if (!r) { el.innerHTML = '<div class="fz-empty">Waiting for the robots</div>'; return; }
    var s = r.state || {}, bs = s.batteryState || {}, st = amrStateOf(r), errs = s.errors || [], p = r.pos || {};
    var next = (s.nodeStates || [])[0], dest = (s.nodeStates || [])[(s.nodeStates || []).length - 1];
    var act = (s.actionStates || []).filter(function (a) { return a.actionStatus !== 'FINISHED'; })[0] || (s.actionStates || [])[0];
    var bt = bs.batteryCharge == null ? 'neutral' : bs.batteryCharge < 20 ? 'error' : bs.batteryCharge < 35 ? 'warning' : 'ok';
    el.innerHTML = '<div style="display:flex;align-items:center;gap:8px"><div style="font-size:20px;font-weight:500">' + esc(AMR.sel) + '</div>' + K.pill(K.humanize(st), { tone: AMR_TONE[st] || 'neutral', dot: true, size: 'md' }) + '</div>'
      + '<div class="fz-caption">' + esc((r.def.manufacturer || '') + ' ' + (r.def.model || '') + ' · ' + K.humanize(r.def.type)) + '</div>'
      + '<div class="amr-bat-row"><span>Battery</span>' + amrBar(bs.batteryCharge, bs.charging ? 'setup' : bt) + '<b>' + fmt(bs.batteryCharge, 0) + ' %</b></div>'
      + '<dl class="fz-meta">'
      + '<dt>Mission</dt><dd title="' + esc(amrInfo(r, 'mission')) + '">' + esc(amrInfo(r, 'mission').split(':')[0] || '-') + '</dd>'
      + '<dt>Order</dt><dd>' + esc(s.orderId || '-') + (s.orderUpdateId ? ' · upd ' + s.orderUpdateId : '') + '</dd>'
      + '<dt>Action</dt><dd>' + (act ? esc(act.actionType) + ' ' + esc(K.humanize(act.actionStatus)) : '-') + '</dd>'
      + '<dt>Next / goal</dt><dd>' + esc((next ? next.nodeId : '-') + ' / ' + (dest ? dest.nodeId : '-')) + '</dd>'
      + '<dt>Last node</dt><dd>' + esc(s.lastNodeId || '-') + '</dd>'
      + '<dt>Speed</dt><dd>' + fmt(r.v, 2) + ' m/s</dd>'
      + '<dt>Position</dt><dd>' + fmt(p.x, 1) + ', ' + fmt(p.y, 1) + ' m · ' + fmt((p.theta || 0) * 180 / Math.PI, 0) + '°</dd>'
      + '<dt>Localization</dt><dd>' + (p.positionInitialized === false ? '<b style="color:var(--mes-status-error-fg)">lost</b>' : 'ok') + ' · ' + fmt(p.localizationScore, 2) + '</dd>'
      + '<dt>Mode</dt><dd>' + esc(s.operatingMode || '-') + '</dd>'
      + '<dt>Loads</dt><dd>' + esc((s.loads || []).map(function (l) { return l.loadId; }).join(', ') || 'none') + '</dd>'
      + '<dt>Battery</dt><dd>' + fmt(bs.batteryVoltage, 1) + ' V · SOH ' + fmt(bs.batteryHealth, 0) + ' % · ' + fmt((bs.reach || 0) / 1000, 1) + ' km</dd>'
      + '</dl>'
      + (errs.length ? '<div style="margin-top:10px">' + errs.map(function (e) { return '<div style="margin:4px 0">' + K.pill(e.errorType, { tone: e.errorLevel === 'FATAL' ? 'error' : 'warning', dot: true, size: 'sm', title: e.errorDescription }) + '<div class="fz-caption">' + esc(e.errorDescription) + '</div></div>'; }).join('') + '</div>' : '')
      + '<div class="fz-caption" style="margin-top:8px">' + (s.safetyState && s.safetyState.eStop !== 'NONE' ? 'E-stop ' + esc(s.safetyState.eStop) + ' · ' : '') + 'updated ' + ago(r.at) + '</div>';
  }
  function amrRobots(b) {
    var serials = Object.keys(AMR.robots).sort();
    if (!serials.length) { b.innerHTML = '<div class="fz-empty">Waiting for VDA 5050 messages</div>'; return; }
    b.innerHTML = '<div style="overflow-x:auto"><table class="fz-table amr-table"><thead><tr><th>Robot</th><th>State</th><th>Battery</th><th>Mission</th><th>Order / next node</th><th class="num">Speed</th><th>Errors</th><th class="num">Updated</th></tr></thead><tbody>'
      + serials.map(function (sn) {
        var r = AMR.robots[sn], s = r.state || {}, bs = s.batteryState || {}, st = amrStateOf(r), errs = s.errors || [], next = (s.nodeStates || [])[0];
        var bt = bs.batteryCharge == null ? 'neutral' : bs.batteryCharge < 20 ? 'error' : bs.batteryCharge < 35 ? 'warning' : 'ok';
        var hs = S['r:' + sn + ':battery'], sl = hs && hs.hist.length > 1 ? K.sparkline(hs.hist.slice(-40).map(function (q) { return q[1]; }), { width: 64, height: 20 }) : '';
        return '<tr class="' + (AMR.sel === sn ? 'amr-selrow' : '') + (isMine(amrInfo(r, 'mission').split(' ')[0]) ? ' amr-mine' : '') + '" data-serial="' + esc(sn) + '"><td><div style="font-weight:500">' + esc(sn) + '</div><div class="fz-caption">' + esc((r.def.model || '') + ' · ' + K.humanize(r.def.type)) + '</div></td>'
          + '<td>' + K.pill(K.humanize(st), { tone: AMR_TONE[st] || 'neutral', dot: true, size: 'sm' }) + '</td>'
          + '<td><div class="amr-bat-row" style="margin:0">' + amrBar(bs.batteryCharge, bs.charging ? 'setup' : bt) + '<b>' + fmt(bs.batteryCharge, 0) + ' %</b>' + sl + '</div></td>'
          + '<td><div>' + esc(amrInfo(r, 'mission').split(':')[0] || '-') + '</div><div class="fz-caption">' + esc((amrInfo(r, 'mission').split(': ')[1] || '').replace(/ > /g, ' → ')) + '</div></td>'
          + '<td><div>' + esc(s.orderId || '-') + '</div><div class="fz-caption">' + esc(next ? 'next ' + next.nodeId : s.lastNodeId ? 'at ' + s.lastNodeId : '') + '</div></td>'
          + '<td class="num">' + fmt(r.v, 2) + ' m/s</td>'
          + '<td>' + (errs.length ? K.pillGroup(errs.map(function (e) { return K.pill(e.errorType, { tone: e.errorLevel === 'FATAL' ? 'error' : 'warning', size: 'sm', title: e.errorDescription }); })) : '<span class="fz-caption">none</span>') + '</td>'
          + '<td class="num">' + ago(r.at) + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    Array.prototype.forEach.call(b.querySelectorAll('tr[data-serial]'), function (tr) { tr.onclick = function () { AMR.sel = tr.getAttribute('data-serial'); dirty.__amr = 1; }; });
  }
  function amrMissions(w, b) {
    var m = AMR.missions;
    if (!m) { b.innerHTML = '<div class="fz-empty">Waiting for the fleet manager (missions every 5 s)</div>'; return; }
    function route(x) { return esc((x.stops || [x.from, x.to]).join(' → ')); }
    if (w.which === 'queue') {
      var q = m.queued || [];
      amrSet(b, '<div class="fz-caption" style="margin-bottom:8px">' + (m.queueLength || 0) + ' queued' + (AMR.kpi ? ' · oldest ' + fmt(AMR.kpi.oldestQueuedS, 0) + ' s · avg wait ' + fmt(AMR.kpi.avgQueueWaitS, 0) + ' s' : '') + '</div>'
        + (q.length ? '<div class="amr-scroll"><table class="fz-table"><thead><tr><th>Mission</th><th>Route</th><th>Priority</th><th class="num">Age</th></tr></thead><tbody>' + q.map(function (x) {
          return '<tr class="' + (isMine(x.id) ? 'amr-mine' : '') + '"><td><div style="font-weight:500">' + esc(x.id) + (isMine(x.id) ? ' ' + K.pill('Yours', { tone: 'primary', size: 'sm' }) : '') + '</div><div class="fz-caption">' + esc(x.name) + '</div></td><td>' + route(x) + '</td><td>' + K.pill('P' + x.priority, { tone: x.priority === 1 ? 'warning' : 'neutral', size: 'sm' }) + (x.late ? ' ' + K.pill('Late', { tone: 'error', size: 'sm' }) : '') + '</td><td class="num">' + fmt(x.ageS, 0) + ' s</td></tr>';
        }).join('') + '</tbody></table></div>' : K.pill('Queue empty: every mission has a robot', { tone: 'ok', dot: true })));
      return;
    }
    var a = m.active || [], rc = m.recent || [];
    amrSet(b, '<div class="amr-scroll"><table class="fz-table"><thead><tr><th>Mission</th><th>Robot</th><th>Route</th><th class="num">Age</th></tr></thead><tbody>'
      + (a.length ? a.map(function (x) {
        var stops = (x.stops || []).map(function (s, i) { return i === x.leg ? '<b>' + esc(s) + '</b>' : esc(s); }).join(' → ');
        return '<tr class="' + (isMine(x.id) ? 'amr-mine' : '') + '"><td><div style="font-weight:500">' + esc(x.id) + (isMine(x.id) ? ' ' + K.pill('Yours', { tone: 'primary', size: 'sm' }) : '') + '</div><div class="fz-caption">' + esc(x.name) + (x.phase ? ' · ' + esc(K.humanize(x.phase)) : '') + '</div></td><td>' + esc(x.robot || '-') + '</td><td>' + stops + '</td><td class="num">' + fmt(x.ageS, 0) + ' s' + (x.late ? ' ' + K.pill('Late', { tone: 'error', size: 'sm' }) : '') + '</td></tr>';
      }).join('') : '<tr><td colspan="4" class="fz-caption">No active missions</td></tr>')
      + '</tbody></table></div><div class="fz-caption" style="margin:12px 0 6px">Recently finished</div><div class="amr-scroll amr-scroll-sm"><table class="fz-table"><tbody>'
      + rc.map(function (x) {
        return '<tr><td>' + esc(x.id) + '</td><td>' + esc(x.robot) + '</td><td>' + K.pill(x.result === 'COMPLETED' ? (x.onTime ? 'On time' : 'Late') : K.humanize(x.result), { tone: x.result !== 'COMPLETED' ? 'error' : x.onTime ? 'ok' : 'warning', size: 'sm', dot: true }) + '</td><td class="num">' + fmt(x.durationS, 0) + ' s</td></tr>';
      }).join('') + '</tbody></table></div>');
  }
  /* AMR lists scroll inside a fixed height (.amr-scroll) instead of growing the page; keep each one's scroll position across the live re-renders */
  function amrSet(b, html) {
    var tops = [].map.call(b.querySelectorAll('.amr-scroll'), function (e) { return e.scrollTop; });
    b.innerHTML = html;
    [].forEach.call(b.querySelectorAll('.amr-scroll'), function (e, i) { if (tops[i]) { e.scrollTop = tops[i]; } });
  }
  function amrAlerts(b) {
    var rows = [];
    Object.keys(AMR.robots).sort().forEach(function (sn) {
      var r = AMR.robots[sn];
      if (r.conn && r.conn !== 'ONLINE') { rows.push([2, K.pill('Offline', { tone: 'offline', dot: true, size: 'sm' }), sn, 'Connection ' + r.conn]); }
      ((r.state || {}).errors || []).forEach(function (e) { rows.push([e.errorLevel === 'FATAL' ? 0 : 1, K.pill(e.errorType, { tone: e.errorLevel === 'FATAL' ? 'error' : 'warning', dot: true, size: 'sm' }), sn, e.errorDescription]); });
    });
    var k = AMR.kpi || {};
    (k.blockedAisles || []).forEach(function (x) { rows.push([1, K.pill('Aisle closed', { tone: 'warning', dot: true, size: 'sm' }), x.edgeId.slice(2), x.reason + ' · ' + fmt(x.leftS / 60, 0) + ' min left']); });
    (k.chargers || []).forEach(function (c) { if (c.state === 'FAULT') { rows.push([1, K.pill('Charger fault', { tone: 'maintenance', dot: true, size: 'sm' }), c.id, 'Out of service']); } });
    rows.sort(function (x, y) { return x[0] - y[0]; });
    amrSet(b, rows.length ? '<div class="amr-scroll"><table class="fz-table"><tbody>' + rows.map(function (x) { return '<tr><td>' + x[1] + '</td><td style="font-weight:500">' + esc(x[2]) + '</td><td class="fz-supporting">' + esc(x[3]) + '</td></tr>'; }).join('') + '</tbody></table></div>'
      : K.pill('No active alerts', { tone: 'ok', dot: true, size: 'lg' }) + '<div class="fz-caption" style="margin-top:6px">' + Object.keys(AMR.robots).length + ' robots reporting</div>');
  }
  function amrEvents(b) {
    var ev = AMR.events;
    amrSet(b, ev.length ? '<div class="amr-events amr-scroll">' + ev.map(function (e) {
      var tone = e.level === 'ERROR' ? 'error' : e.level === 'WARNING' ? 'warning' : 'info';
      return '<div class="amr-ev">' + K.pill(K.humanize(e.type || e.level), { tone: tone, size: 'sm', dot: true }) + '<span class="amr-evtx">' + esc(e.text) + '</span><span class="fz-caption">' + esc(String(e.timestamp || '').slice(11, 19)) + '</span></div>';
    }).join('') + '</div>' : '<div class="fz-empty">Fleet events appear here as they happen (missions, faults, charging, traffic)</div>');
  }
  function amrTree() {
    var out = [];
    Object.keys(AMR.robots).sort().forEach(function (sn) {
      var r = AMR.robots[sn], s = r.state || {}, bs = s.batteryState || {}, p = r.pos || {}, st = amrStateOf(r), cap = ago(r.at);
      function L(path, v, html) { out.push({ path: ['Robots', sn].concat(path), leaf: { value: v, valueHtml: html, caption: cap } }); }
      L(['State'], null, K.pill(K.humanize(st), { tone: AMR_TONE[st] || 'neutral', dot: true, size: 'sm' }));
      /* connection is retained, sent once when the robot connects: a page opened later sees it only if the robot reconnects */
      L(['Connection'], r.conn || (r.at ? 'not seen (retained, sent on connect)' : '-')); L(['Operating mode'], s.operatingMode || '-');
      L(['Battery', 'Charge'], fmt(bs.batteryCharge, 1) + ' %'); L(['Battery', 'Voltage'], fmt(bs.batteryVoltage, 1) + ' V'); L(['Battery', 'Health'], fmt(bs.batteryHealth, 0) + ' %'); L(['Battery', 'Charging'], fmt(bs.charging));
      L(['Position', 'x'], fmt(p.x, 2) + ' m'); L(['Position', 'y'], fmt(p.y, 2) + ' m'); L(['Position', 'theta'], fmt(p.theta, 3) + ' rad'); L(['Position', 'Initialized'], fmt(p.positionInitialized)); L(['Position', 'Map'], p.mapId || '-');
      L(['Velocity'], fmt(r.v, 2) + ' m/s'); L(['Order', 'orderId'], s.orderId || '-'); L(['Order', 'orderUpdateId'], fmt(s.orderUpdateId)); L(['Order', 'lastNodeId'], s.lastNodeId || '-');
      L(['Order', 'Nodes to go'], fmt((s.nodeStates || []).length)); L(['Mission'], amrInfo(r, 'mission') || '-'); L(['Loads'], fmt((s.loads || []).length));
      (s.errors || []).forEach(function (e, i) { L(['Errors', e.errorType + (i ? ' ' + (i + 1) : '')], null, K.pill(e.errorLevel, { tone: e.errorLevel === 'FATAL' ? 'error' : 'warning', size: 'sm' }) + ' ' + esc(e.errorDescription)); });
      if (r.fs && r.fs.typeSpecification) { L(['Factsheet', 'Series'], r.fs.typeSpecification.seriesName); L(['Factsheet', 'Class'], r.fs.typeSpecification.agvClass); L(['Factsheet', 'Max load'], fmt(r.fs.typeSpecification.maxLoadMass) + ' kg'); L(['Factsheet', 'Max speed'], fmt(r.fs.physicalParameters && r.fs.physicalParameters.speedMax, 1) + ' m/s'); }
    });
    var k = AMR.kpi;
    if (k) {
      Object.keys(k).forEach(function (f) { if (typeof k[f] === 'number') { out.push({ path: ['Fleet manager', 'KPIs', K.humanize(f)], leaf: { value: fmt(k[f]), caption: ago(AMR.kpiAt) } }); } });
      Object.keys(k.byState || {}).forEach(function (s) { if (k.byState[s]) { out.push({ path: ['Fleet manager', 'Robots by state', K.humanize(s)], leaf: { value: String(k.byState[s]) } }); } });
      (k.chargers || []).forEach(function (c) { out.push({ path: ['Fleet manager', 'Chargers', c.id], leaf: { valueHtml: K.pill(K.humanize(c.state), { tone: c.state === 'FAULT' ? 'error' : c.state === 'CHARGING' ? 'setup' : c.state === 'FREE' ? 'ok' : 'idle', size: 'sm', dot: true }) + (c.robot ? ' ' + esc(c.robot) : '') } }); });
    }
    if (AMR.missions) { out.push({ path: ['Fleet manager', 'Missions', 'Queued'], leaf: { value: String(AMR.missions.queueLength) } }); out.push({ path: ['Fleet manager', 'Missions', 'Active'], leaf: { value: String((AMR.missions.active || []).length) } }); }
    return K.treeFromPaths(out);
  }

  /* ---------- AMR: "your missions" tracker ----------
     Missions are sent with the screen's native "Send mission request" form; its inline flow runs simsAmrMissionRequest
     and writes the answer into the bridge field simsAmrReply. Accepted missions are followed here, live, from the fleet
     manager's missions topic (remembered in this browser). */
  var MINE_KEY = 'simsAmrMyMissions';
  AMR.mine = (function () { try { return JSON.parse(localStorage.getItem(MINE_KEY) || '{}') || {}; } catch (e) { return {}; } })();
  function saveMine() { try { localStorage.setItem(MINE_KEY, JSON.stringify(AMR.mine)); } catch (e) { /* storage off */ } }
  function isMine(id) { return !!(id && AMR.mine[id]); }
  var REQ_STEPS = { transport: ['QUEUED', 'ASSIGNED', 'TO_SOURCE', 'LOADING', 'TO_DESTINATION', 'UNLOADING', 'DONE'], charge: ['QUEUED', 'ASSIGNED', 'TO_CHARGER', 'DONE'], park: ['QUEUED', 'ASSIGNED', 'TO_PARKING', 'DONE'] };
  var STEP_LABEL = { QUEUED: 'Queued', ASSIGNED: 'Assigned', TO_SOURCE: 'Driving to source', LOADING: 'Loading', TO_DESTINATION: 'Driving to destination', UNLOADING: 'Unloading', TO_CHARGER: 'Driving to charger', TO_PARKING: 'Driving to parking', DONE: 'Done', FAILED: 'Failed', CANCELLED: 'Cancelled' };
  function findMission(id) {
    var m = AMR.missions || {}, all = [].concat(m.queued || [], m.active || [], m.recent || []);
    for (var i = 0; i < all.length; i++) { if (all[i].id === id) { return all[i]; } }
    return null;
  }
  var REQ = { last: null, reply: null };
  /* the native form's answer (bridge field simsAmrReply) */
  function amrReply(r) {
    REQ.reply = r;
    if (r && r.accepted && r.missionId && !AMR.mine[r.missionId]) {
      AMR.mine[r.missionId] = { sentAt: (r.at || Date.now()) - (r.ms || 0), acceptedAt: r.at || Date.now(), type: r.type || 'transport', requestId: r.requestId, mission: r.mission };
      var ids = Object.keys(AMR.mine).sort(function (a, b) { return AMR.mine[b].sentAt - AMR.mine[a].sentAt; });
      ids.slice(20).forEach(function (x) { delete AMR.mine[x]; });
      saveMine();
      REQ.last = r.missionId;
    }
    dirty.__amr = 1;
  }
  function amrRequest(w, b, el) {
    var R = el.__req;
    if (!R) {
      R = el.__req = { last: null };
      b.innerHTML = '<div class="amr-req-note fz-caption"></div><div class="amr-mine"></div>';
      R.note = b.querySelector('.amr-req-note'); R.mineEl = b.querySelector('.amr-mine');
    }
    R.last = REQ.last;
    var r = REQ.reply;
    R.note.innerHTML = 'Send missions with the <b>Send mission request</b> form at the top of this screen (native Fuuz form; its inline flow calls the fleet manager).'
      + (r ? '<div style="margin-top:6px">' + (r.accepted ? K.pill('Accepted: ' + r.missionId, { tone: 'ok', dot: true, size: 'sm' }) + ' <span>' + esc((r.ms || 0) + ' ms round trip') + '</span>'
        : K.pill('Rejected', { tone: 'error', dot: true, size: 'sm' }) + ' ' + esc(r.reason || 'no answer')) + '</div>' : '');
    reqTracker(R);
  }
  /* "your missions": a stepper per mission sent from this browser, from the fleet manager's missions topic */
  function reqTracker(R) {
    var ids = Object.keys(AMR.mine).sort(function (a, b) { return AMR.mine[b].sentAt - AMR.mine[a].sentAt; }).slice(0, 20);
    if (!ids.length) { R.mineEl.innerHTML = '<div class="fz-caption">Missions you send appear here and are highlighted on the map until they finish.</div>'; return; }
    /* the list scrolls inside a fixed height (newest first); keep the user's scroll position across re-renders */
    var old = R.mineEl.querySelector('.amr-mine-list'), top = old && R.shownLast === R.last ? old.scrollTop : 0; /* a newly sent mission scrolls back to the top */
    R.shownLast = R.last;
    R.mineEl.innerHTML = '<div class="amr-mine-title">Your missions <span class="fz-caption">(' + ids.length + ')</span></div><div class="amr-mine-list">' + ids.map(function (id) {
      var me = AMR.mine[id], seen = findMission(id), m = seen || me.mission || { id: id, phase: 'QUEUED', stops: [] };
      /* remember the last state seen, so a reload (or a mission gone from the recent list) shows where it got to */
      if (seen && (!me.mission || me.mission.phase !== seen.phase || me.mission.robot !== seen.robot)) { me.mission = seen; saveMine(); }
      var steps = REQ_STEPS[me.type] || REQ_STEPS.transport, ph = m.phase || (m.result === 'COMPLETED' ? 'DONE' : 'QUEUED'), at = steps.indexOf(ph), times = m.times || {};
      var t0 = times.QUEUED ? Date.parse(times.QUEUED) : me.sentAt;
      var fin = ph === 'DONE' || ph === 'FAILED' || ph === 'CANCELLED';
      var head = '<div class="amr-mine-head"><b>' + esc(id) + '</b> ' + K.pill(STEP_LABEL[ph] || K.humanize(ph), { tone: ph === 'DONE' ? 'ok' : fin ? 'error' : 'info', dot: true, size: 'sm', pulse: !fin })
        + '<span class="fz-caption">' + esc((m.name || me.type) + ' · ' + (m.stops || []).join(' → ') + (m.robot ? ' · ' + m.robot : ph === 'QUEUED' && m.pinned ? ' · waiting for ' + m.pinned : '') + (m.load ? ' · ' + m.load : '')) + '</span></div>';
      var bar = '<ol class="amr-steps">' + steps.map(function (s, i) {
        var st = at < 0 ? '' : i < at || (i === at && s === 'DONE') ? 'done' : i === at ? 'now' : '';
        var tt = times[s] ? '+' + Math.max(0, Math.round((Date.parse(times[s]) - t0) / 1000)) + ' s' : '';
        return '<li class="' + st + '"><i></i><span>' + esc(STEP_LABEL[s]) + '</span><em>' + esc(tt) + '</em></li>';
      }).join('') + '</ol>';
      return '<div class="amr-mine-row' + (R.last === id ? ' last' : '') + '">' + head + bar + '</div>';
    }).join('') + '</div>';
    if (top) { R.mineEl.querySelector('.amr-mine-list').scrollTop = top; }
  }

  function onMessage(ev, bk, stream) {
    var t = Date.now();
    var m = ev && ev.body !== undefined ? ev.body : ev;
    if (typeof m === 'string') { try { m = JSON.parse(m); } catch (e) { /* keep string */ } }
    var topic = (ev && (ev.routingKey || ev.topic)) || (m && (m.routingKey || m.topic)) || '';
    var val = m && typeof m === 'object' && 'value' in m && Object.keys(m).length <= 4 ? parseText(m.value) : (m && m.payload !== undefined ? m.payload : m);
    if (raw.length < 8) { raw.push({ bk: bk, ev: ev }); }
    var key = String(topic).split('.').pop();
    if (stream && (stream.kind === 'aidc' || stream.kind === 'i3x')) { key = stream.subKey; }
    if (!key || !(C.subs && C.subs[key])) {
      /* the routing key may be the bare subscription id: sims.<device>.<key> */
      var id = (m && (m.deviceSubscriptionId || m.subscriptionId)) || '';
      if (id) { key = String(id).split('.').pop(); }
    }
    if (!key) { return; }
    total++; rateWin.push(t); lastMsgAt = t;
    /* HTTP ingest snapshots: the bridge delivers { topic, value: { body, query, ... } }, so the snapshot is the value */
    var snap = val && typeof val === 'object' ? val : m;
    if (C.kind === 'mtc') { ingestMtc(snap, t); return; }
    if (stream && stream.kind === 'aidc') { ingestAidc(snap, t); return; }
    if (stream && stream.kind === 'i3x') { ingestI3x(snap, t); return; }
    if (C.kind === 'amr') { ingestAmr(key, val, t); return; }
    var v = unwrap(val);
    /* a JSON message (Open Protocol results): every field as <prefix><field>, the message itself as a short summary */
    var fp = (C.flatten || {})[key];
    if (fp !== undefined) {
      if (typeof v === 'string') {
        var opr = opResult(v);
        if (opr && opr.skip) { return; }
        if (opr) { v = opr; } else { try { v = JSON.parse(v); } catch (e) { /* keep string */ } }
      }
      var o = v && typeof v === 'object' && v.data && typeof v.data === 'object' && !Array.isArray(v.data) ? v.data : v;
      if (o && typeof o === 'object' && !Array.isArray(o)) {
        Object.keys(o).forEach(function (f) { put(fp + f, o[f], t); });
        put(key, o.mid ? 'MID ' + o.mid + (o.tighteningId ? ' · #' + o.tighteningId : '') : 'message', t);
        return;
      }
    }
    put(key, C.kind === 'mqtt' ? (v && v.topic ? v.topic : v) : v, t);
    derive(key, val, t);
    if (C.kind === 'mqtt') { ingestMqtt(key, val, t); }
  }

  /* ---------- the bridge: native screen fields that the screen's inline web flows and forms fill ----------
     The page reads them in the screen's DOM (same-origin srcdoc) by data-data-path; it makes no API calls. */
  function streams() { return C.streams && C.streams.length ? C.streams : [null]; }
  /* what a stream follows, in words (the inline flow's Device Subscription filter) */
  function streamLabel(st) {
    var s = st || C, dev = s.streamDevice || s.device || C.device;
    return dev + (s.subKey ? ' subscription sims.' + dev + '.' + s.subKey : ' (every subscription)') + ' on ' + (s.gateway || C.gateway);
  }
  var PDOC = null; try { PDOC = P.document; } catch (e) { PDOC = null; }
  function watchField(path, cb) {
    var el = null, obs = null, last = null;
    function read() {
      if (!el) { return; }
      /* a DisplayText renders its label and its value as paragraphs: the value is the last one */
      var ps = el.querySelectorAll('p'), t = (ps.length ? ps[ps.length - 1] : el).textContent || '';
      t = t.trim();
      if (t && t !== last) {
        last = t;
        try { cb(t); if (lastErr && lastErr.indexOf('bridge ' + path) === 0) { lastErr = null; } } catch (e) { lastErr = 'bridge ' + path + ': ' + e.message; }
      }
    }
    function attach() {
      if (el && el.isConnected) { return true; }
      el = PDOC ? PDOC.querySelector('[data-data-path="' + path + '"]') : null;
      if (obs) { obs.disconnect(); obs = null; }
      if (!el) { return false; }
      obs = new MutationObserver(read); obs.observe(el, { subtree: true, childList: true, characterData: true });
      read(); return true;
    }
    attach(); setInterval(attach, 1000);
    return function () { return !!(el && el.isConnected); };
  }
  var feedOn = function () { return false; }, lastSeq = 0;
  function startBridge() {
    if (!PDOC) { lastErr = 'the screen is not reachable from the page'; return; }
    feedOn = watchField('simsFeed', function (t) {
      var m = JSON.parse(t);
      if (m.n && m.n === lastSeq) { return; }
      lastSeq = m.n;
      onMessage({ topic: m.topic, value: m.value }, '', streams()[m.s || 0]);
    });
    watchField('simsHealth', function (t) { applyHealth(JSON.parse(t)); });
    watchField('simsSeed', function (t) { applySeed(JSON.parse(t)); });
    if (C.site) { watchField('simsSite', function (t) { var v = JSON.parse(t); SITE = typeof v === 'string' ? JSON.parse(v) : v; SITE.__at = Date.now(); dirty.__site = 1; }); }
    if (C.kind === 'amr') { watchField('simsAmrReply', function (t) { amrReply(JSON.parse(t)); }); }
    setInterval(function () { connected = feedOn(); }, 1000);
  }

  /* ---------- health (the health form, via the bridge) ---------- */
  var HEALTH = null, SUBS = [], healthErr = null;
  function applyHealth(r) {
    if (!r || r.error) { healthErr = (r && r.error) || 'no health data'; renderHealth(); return; }
    healthErr = null;
    var e = (r.deviceGatewayDevice || {}).edges || []; HEALTH = e.length ? e[0].node : null;
    SUBS = ((r.deviceSubscription || {}).edges || []).map(function (x) { return x.node; });
    renderHealth(); buildTable();
  }

  /* ---------- charts and components: the shared-ui kit ports in kit.js (window.FzKit) ---------- */
  var K = window.FzKit;
  /* the layouts in devices.mjs name colors; the kit speaks in tones */
  var TONE_OF = { '#2e7d32': 'ok', '#ed6c02': 'warning', '#d32f2f': 'error', '#0288d1': 'info', '#757575': 'neutral', '#3949ab': 'info', '#00897b': 'ok' };
  function toneOf(label, color) { return TONE_OF[String(color || '').toLowerCase()] || K.toneFor(label); }
  function gaugeRanges(w) {
    var bs = w.bands || [], max = w.max == null ? 100 : w.max;
    return bs.map(function (b, i) { return { from: b[0], to: i + 1 < bs.length ? bs[i + 1][0] : max, tone: toneOf('', b[1]) }; });
  }
  var gid = 0;
  /* Monotone cubic (Fritsch-Carlson): passes through every sample, never overshoots and never
     doubles back in x, so uneven sample spacing can't make the line loop. */
  function smooth(pts) {
    var p = pts.slice().sort(function (a, b) { return a[0] - b[0]; }).filter(function (q, i, arr) { return !i || q[0] - arr[i - 1][0] > 0.05; });
    var n = p.length, i, d = 'M' + p[0][0].toFixed(1) + ' ' + p[0][1].toFixed(1);
    if (n < 3) { for (i = 1; i < n; i++) { d += 'L' + p[i][0].toFixed(1) + ' ' + p[i][1].toFixed(1); } return d; }
    var dx = [], m = [], t = [];
    for (i = 0; i < n - 1; i++) { dx[i] = p[i + 1][0] - p[i][0]; m[i] = (p[i + 1][1] - p[i][1]) / dx[i]; }
    t[0] = m[0]; t[n - 1] = m[n - 2];
    for (i = 1; i < n - 1; i++) { t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2; }
    for (i = 0; i < n - 1; i++) {
      if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
      var al = t[i] / m[i], be = t[i + 1] / m[i], h = al * al + be * be;
      if (h > 9) { var k = 3 / Math.sqrt(h); t[i] = k * al * m[i]; t[i + 1] = k * be * m[i]; }
    }
    for (i = 0; i < n - 1; i++) {
      var x0 = p[i][0], y0 = p[i][1], x1 = p[i + 1][0], y1 = p[i + 1][1], s = dx[i] / 3;
      d += 'C' + (x0 + s).toFixed(1) + ' ' + (y0 + t[i] * s).toFixed(1) + ' ' + (x1 - s).toFixed(1) + ' ' + (y1 - t[i + 1] * s).toFixed(1) + ' ' + x1.toFixed(1) + ' ' + y1.toFixed(1);
    }
    return d;
  }
  /* TagTrend look: kit chart theme (series palette, grid, axis, label), 12px ticks. Drawn at the card's real pixel width
     (opts.w), so text is never stretched and every chart has the same tick size whatever its card width. */
  var DASH = ['', '6 3', '2 3', '10 3 2 3'];
  function trendSvg(series, opts) {
    var t = K.chartTheme(), W = Math.max(240, Math.round(opts.w || 640)), H = opts.h || 220, L = 52, R = 12, T = 12, B = 26, now = Date.now(), span = (opts.span || 180) * 1000;
    var first = Infinity; series.forEach(function (s) { var hs = S[s.key] ? S[s.key].hist : []; if (hs.length) { first = Math.min(first, hs[0][0]); } });
    if (isFinite(first)) { span = Math.max(20000, Math.min(span, (now - first) * 1.05)); }
    var lo = Infinity, hi = -Infinity;
    series.forEach(function (s) { s.pts = (S[s.key] ? S[s.key].hist : []).filter(function (p) { return p[0] >= now - span; }).sort(function (a, b) { return a[0] - b[0]; }); s.pts.forEach(function (p) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }); });
    if (opts.min != null) { lo = Math.min(lo, opts.min); } if (opts.max != null) { hi = Math.max(hi, opts.max); }
    /* values that are never negative (counts, quantities, or a widget whose min is 0) keep the axis at or above 0 */
    var floor0 = opts.min === 0 || (isFinite(lo) && lo >= 0);
    if (!isFinite(lo)) { lo = 0; hi = 1; } if (hi - lo < 1e-9) { hi = lo + Math.max(1, Math.abs(lo) * 0.1); lo -= (hi - lo) * 0.5; }
    var pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
    if (floor0 && lo < 0) { lo = 0; }
    /* tick labels: enough decimals to tell neighbouring ticks apart (PUE 1.205 / 1.210 / 1.215, not 1.21 three times) */
    var tstep = (hi - lo) / 4, tdp = Math.max(0, Math.min(4, Math.ceil(-Math.log10(tstep) + 0.3)));
    function X(x) { return L + (W - L - R) * (1 - (now - x) / span); } function Y(v) { return T + (H - T - B) * (1 - (v - lo) / (hi - lo)); }
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" style="width:100%;height:' + H + 'px;display:block">';
    for (var g = 0; g <= 4; g++) { var gv = lo + (hi - lo) * g / 4, gy = Y(gv); s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + gy.toFixed(1) + '" y2="' + gy.toFixed(1) + '" stroke="' + t.grid + '" stroke-width="1" vector-effect="non-scaling-stroke"/><text x="' + (L - 8) + '" y="' + (gy + 4).toFixed(1) + '" text-anchor="end" font-size="12" fill="' + t.label + '">' + esc(fmt(gv, tdp)) + '</text>'; }
    s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + (H - B) + '" y2="' + (H - B) + '" stroke="' + t.axis + '" stroke-width="1" vector-effect="non-scaling-stroke"/>';
    for (var k = 0; k <= 3; k++) { var tx = L + (W - L - R) * k / 3; s += '<text x="' + tx.toFixed(1) + '" y="' + (H - 6) + '" text-anchor="' + (k === 3 ? 'end' : 'middle') + '" font-size="12" fill="' + t.label + '">' + (k === 3 ? 'now' : '-' + Math.round((span / 1000) * (1 - k / 3)) + 's') + '</text>'; }
    series.forEach(function (sr, i) {
      sr.c = t.series[i % t.series.length];
      if (!sr.pts.length) { return; }
      var pts = sr.pts.map(function (p) { return [X(p[0]), Y(p[1])]; });
      if (sr.step) { var st = []; pts.forEach(function (p, j) { if (j) { st.push([p[0], pts[j - 1][1]]); } st.push(p); }); st.push([W - R, pts[pts.length - 1][1]]); pts = st; } else { pts.push([W - R, pts[pts.length - 1][1]]); }
      var line = sr.step ? pts.map(function (p, j) { return (j ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join('') : smooth(pts);
      if (series.length === 1) { s += '<path d="' + line + 'L' + pts[pts.length - 1][0].toFixed(1) + ' ' + (H - B) + 'L' + pts[0][0].toFixed(1) + ' ' + (H - B) + 'Z" fill="' + sr.c + '" opacity="0.14"/>'; }
      /* each series its own color and dash, so lines that sit on top of each other (phases A / B / C) stay apart */
      s += '<path d="' + line + '" fill="none" stroke="' + sr.c + '" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"' + (DASH[i % 4] ? ' stroke-dasharray="' + DASH[i % 4] + '"' : '') + '/>';
    });
    gid++;
    return s + '</svg>';
  }
  function spark(key) { var hst = S[key] ? S[key].hist.slice(-60) : []; return K.sparkline(hst.map(function (p) { return p[1]; }), { width: 120, height: 26 }); }

  /* ---------- layout ---------- */
  var root = document.getElementById('root');
  var W = {};    /* widget id -> { w, el, set|body } */
  var dirty = {};
  function sub(key) { return (C.subs || {})[key] || {}; }

  function buildHeader() {
    var hdr = h('div', { class: 'fz-hdr' }, [
      h('div', { style: 'min-width:280px;flex:1' }, [h('div', { class: 'fz-page-title', text: C.title }), h('div', { class: 'fz-supporting', text: C.subtitle || '' }),
        h('div', { html: K.pillGroup((C.chips || []).map(function (c) { return K.pill(c, { variant: 'outline', size: 'sm' }); })) })]),
      h('div', { class: 'fz-live', id: 'live' })
    ]);
    root.appendChild(hdr);
  }
  /* health: SurfaceCards with a StatusPill and supporting text */
  function healthCard(id, title) {
    var sc = K.surfaceCard(title); sc.el.id = id; sc.body.innerHTML = '<div class="hp"></div><div class="fz-supporting hm" style="margin-top:8px"></div>';
    return sc.el;
  }
  function buildHealth() {
    root.appendChild(h('div', { class: 'fz-section-title', text: 'Device health' }));
    root.appendChild(h('div', { class: 'fz-grid' }, [healthCard('hDev', 'Device'), healthCard('hLink', 'Device on gateway'), healthCard('hGw', 'Gateway'), healthCard('hStream', 'Live stream')]));
  }
  function setHealth(id, ok, st, ms) {
    var el = document.getElementById(id); if (!el) { return; }
    el.querySelector('.hp').innerHTML = K.pill(st, { tone: ok === true ? 'ok' : ok === false ? 'error' : 'neutral', dot: true, size: 'lg' });
    el.querySelector('.hm').innerHTML = ms;
  }
  function renderHealth() {
    if (healthErr) { setHealth('hDev', null, 'Unavailable', esc(healthErr)); return; }
    if (!HEALTH) { setHealth('hDev', false, 'Not linked', 'This device is not linked to a gateway in this tenant.'); return; }
    var d = HEALTH.device || {}, g = HEALTH.deviceGateway || {};
    /* Fuuz keeps status on the gateway link; the device record's own status is often never set */
    var dok = d.statusOk != null ? d.statusOk : HEALTH.statusOk, dAt = d.statusLastUpdatedAt || HEALTH.statusLastUpdatedAt;
    setHealth('hDev', d.active === false ? false : dok, d.active === false ? 'Inactive' : dok === false ? 'Fault' : dok ? 'Healthy' : 'Unknown',
      esc(d.name || C.device) + '<br>' + esc((d.deviceDriver || {}).name || '') + (d.active === false ? '' : ' · active') + (d.statusMessage ? '<br>' + esc(d.statusMessage) : '') + '<br><span class="fz-caption">checked ' + ago(Date.parse(dAt)) + '</span>');
    var m = HEALTH.deviceMetrics || {}, mk = Object.keys(m).slice(0, 4).map(function (k) { return esc(K.humanize(k)) + ': <b>' + esc(fmt(m[k])) + '</b>'; }).join('<br>');
    setHealth('hLink', HEALTH.statusOk, HEALTH.statusOk === false ? 'Fault' : HEALTH.statusOk ? 'Connected' : 'Unknown',
      (HEALTH.statusMessage ? esc(HEALTH.statusMessage) + '<br>' : '') + (mk || SUBS.length + ' subscriptions') + '<br><span class="fz-caption">checked ' + ago(Date.parse(HEALTH.statusLastUpdatedAt)) + '</span>');
    setHealth('hGw', g.socketActive === false ? false : g.statusOk, g.socketActive ? 'Online' : g.socketActive === false ? 'Offline' : 'Unknown',
      esc(g.name || C.gateway) + (g.applicationVersion ? ' · v' + esc(g.applicationVersion) : '') + (g.statusMessage ? '<br>' + esc(g.statusMessage) : '') + '<br><span class="fz-caption">socket ' + (g.socketActive ? 'active' : 'inactive') + '</span>');
  }
  function renderStream() {
    var now = Date.now(); while (rateWin.length && rateWin[0] < now - 5000) { rateWin.shift(); }
    var rate = rateWin.length / 5, fresh = lastMsgAt && now - lastMsgAt < 30000;
    if (!S.__rate || now - S.__rate.at >= 1000) { put('__rate', +rate.toFixed(2), now); }
    var rt = rate < 10 ? rate.toFixed(1) : String(Math.round(rate));
    var st = lastErr ? 'Error' : connected ? (fresh ? 'Live' : 'Waiting') : 'Connecting';
    document.getElementById('live').innerHTML = K.pill(st, { tone: lastErr ? 'error' : connected && fresh ? 'ok' : connected ? 'warning' : 'info', pulse: connected && fresh, dot: true, size: 'lg' })
      + '<div class="fz-caption">' + (lastErr ? esc(lastErr) : rt + ' msg/s · ' + total.toLocaleString() + ' messages') + '</div>';
    setHealth('hStream', lastErr ? false : connected && fresh ? true : null, lastErr ? 'Error' : connected ? (fresh ? 'Streaming' : 'Waiting') : 'Connecting',
      total.toLocaleString() + ' messages · ' + Object.keys(S).filter(function (k) { return C.subs && C.subs[k]; }).length + ' of ' + Object.keys(C.subs || {}).length + ' subscriptions reporting<br><span class="fz-caption">last message ' + ago(lastMsgAt) + '</span>');
  }

  /* ── site context (C.site): map, observed weather, forecast and news, fetched in the cloud by the layout's site flow
     through HTTP connections and handed over in the hidden field simsSite. Map tiles arrive as base64 PNGs. ── */
  var SITE = null;
  function siteWidget(w, b) {
    var x = SITE;
    if (!x) { b.innerHTML = '<div class="fz-caption">Waiting for the site context (' + esc(C.site.flow) + ')…</div>'; return; }
    var errs = (x.errors || []).length ? '<div class="fz-caption" style="color:var(--mes-error, #d32f2f)">' + esc(x.errors.join(' · ')) + '</div>' : '';
    var when = '<div class="fz-caption">fetched ' + ago(x.__at) + (x.fetchedAt ? ' · ' + esc(String(x.fetchedAt).slice(11, 16)) + ' UTC' : '') + '</div>';
    if (w.type === 'sitemap') {
      var m = x.map || {}, L = x.location || {}, tl = (m.tiles || []).filter(function (t) { return t.png; });
      var mk = m.marker || { x: 256, y: 256 };
      b.innerHTML = (tl.length ? '<div style="position:relative;width:100%;aspect-ratio:1/1;overflow:hidden;border-radius:6px;background:#dfe3e6">'
        + tl.map(function (t) { return '<img alt="" src="data:image/png;base64,' + t.png + '" style="position:absolute;left:' + (t.dx * 50) + '%;top:' + (t.dy * 50) + '%;width:50%;height:50%">'; }).join('')
        + '<div title="' + esc(C.site.name || '') + '" style="position:absolute;left:' + (mk.x / 5.12) + '%;top:' + (mk.y / 5.12) + '%;width:16px;height:16px;margin:-8px 0 0 -8px;border-radius:50%;background:#d32f2f;border:3px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.5)"></div>'
        + '<div style="position:absolute;right:0;bottom:0;background:rgba(255,255,255,.8);color:#333;font-size:10px;padding:1px 4px">' + esc(m.attribution || '') + '</div></div>'
        : '<div class="fz-caption">No map tiles</div>')
        + '<div style="margin-top:6px;font-weight:500">' + esc(C.site.name || '') + '</div><div class="fz-caption">' + esc([L.city, L.state].filter(Boolean).join(', ')) + ' · ' + fmt(L.lat, 4) + ', ' + fmt(L.lon, 4) + (L.office ? ' · NWS ' + esc(L.office) : '') + '</div>' + errs;
    } else if (w.type === 'siteweather') {
      var o = x.observation || {}, bo = S.oat ? S.oat.n : null, d = bo != null && o.tempF != null ? bo - o.tempF : null;
      var row = function (k, v) { return '<tr><td class="fz-supporting">' + k + '</td><td style="text-align:right;font-weight:500">' + v + '</td></tr>'; };
      b.innerHTML = '<div style="display:flex;align-items:baseline;gap:8px"><span style="font-size:32px;font-weight:600">' + fmt(o.tempF, 1) + '</span><span>°F</span><span class="fz-supporting">' + esc(o.text || '') + '</span></div>'
        + '<table class="fz-table"><tbody>' + row('Humidity', fmt(o.rh, 0) + ' %') + row('Dew point', fmt(o.dewpointF, 1) + ' °F') + row('Wind', fmt(o.windMph, 0) + ' mph' + (o.windDir != null ? ' from ' + fmt(o.windDir, 0) + '°' : ''))
        + row('Pressure', fmt(o.pressureInHg, 2) + ' inHg') + row('Building OAT sensor', fmt(bo, 1) + ' °F' + (d != null ? ' (' + (d >= 0 ? '+' : '') + fmt(d, 1) + ')' : '')) + '</tbody></table>'
        + '<div class="fz-caption">NWS station ' + esc(o.station || '-') + (o.time ? ' · observed ' + esc(String(o.time).slice(11, 16)) + ' UTC' : '') + '</div>' + when;
    } else if (w.type === 'siteforecast') {
      var f = x.forecast || [];
      b.innerHTML = f.length ? '<table class="fz-table"><tbody>' + f.map(function (p) { return '<tr><td style="font-weight:500">' + esc(p.name) + '</td><td style="text-align:right">' + fmt(p.tempF, 0) + ' °F</td><td class="fz-supporting">' + esc(p.short) + (p.rain ? ' · ' + fmt(p.rain, 0) + '% rain' : '') + '</td></tr>'; }).join('') + '</tbody></table>' + when : '<div class="fz-caption">No forecast</div>' + errs;
    } else if (w.type === 'sitenews') {
      var n = x.news || [];
      b.innerHTML = n.length ? '<div class="amr-scroll"><table class="fz-table"><tbody>' + n.map(function (a) { return '<tr><td><a href="' + esc(a.link) + '" target="_blank" rel="noopener noreferrer" style="color:inherit;font-weight:500;text-decoration:none">' + esc(a.title) + '</a><div class="fz-caption">' + esc(a.source || '') + (a.time ? ' · ' + esc(String(a.time).slice(0, 16)) : '') + '</div></td></tr>'; }).join('') + '</tbody></table></div><div class="fz-caption">Google News RSS · ' + esc(C.site.news || '') + '</div>' : '<div class="fz-caption">No news</div>' + errs;
    }
  }

  /* one kit component per widget: KpiTile for values, SurfaceCard for gauges, trends and lists */
  var TILE = { kpi: 1, counter: 1, text: 1, state: 1, lamp: 1 };
  function card(w) {
    var label = w.label || sub(w.key).label || w.key, id = 'w' + Object.keys(W).length, o;
    if (TILE[w.type]) { var kt = K.kpiTile(label); o = { w: w, el: kt.el, set: kt.set }; }
    else { var sc = K.surfaceCard(label, w.type === 'trend' ? (w.unit || '') : w.type === 'tree' ? (w.subtitle || 'Live values, updated as they stream in') : /^amr/.test(w.type) ? (w.subtitle || '') : ''); o = { w: w, el: sc.el, body: sc.body };
      if (w.type === 'tree') { sc.body.style.padding = '0'; o.tree = K.treeView(sc.body, { maxHeight: w.maxHeight || '520px', defaultDepth: w.depth == null ? 'auto' : w.depth }); } }
    W[id] = o; return o.el;
  }
  function buildSections() {
    (C.sections || []).forEach(function (sec) {
      root.appendChild(h('div', { class: 'fz-section-title', text: sec.title }));
      /* gN: at most N columns (a section of 8 tiles is two rows of 4, as the reference dashboards), fewer when narrow */
      var cols = sec.cols || 'g4', min = { g4: 220, g3: 280, g2: 440, g1: 9999 }[cols] || 220, ncol = +cols.slice(1) || 4;
      var grid = h('div', { class: 'fz-grid', style: '--fz-min:' + (min === 9999 ? '100%' : min + 'px') + ';--fz-cols:' + ncol });
      sec.widgets.forEach(function (w) { grid.appendChild(card(w)); });
      root.appendChild(grid);
    });
  }
  var tbody = null;
  function buildTableShell() {
    root.appendChild(h('div', { class: 'fz-section-title', text: 'All subscriptions' }));
    var c = h('div', { class: 'fz-card', style: 'overflow-x:auto;overflow-y:hidden' });
    var t = h('table', { class: 'fz-table' }, [h('thead', { html: '<tr><th>Subscription</th><th>Value</th><th>Trend</th><th class="num">Updates</th><th class="num">Last update</th></tr>' })]);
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
      var tr = h('tr', null, [h('td', { html: '<div style="font-weight:500">' + esc(meta.label || srv.name || k.replace(/^v:/, '')) + '</div><div class="fz-caption">' + esc(srv.description || meta.note || srv.name || '') + '</div>' }), h('td'), h('td'), h('td', { class: 'num' }), h('td', { class: 'num' })]);
      rowEls[k] = tr; tbody.appendChild(tr);
    });
    keys.forEach(function (k) { dirty[k] = 1; });
  }
  function shortVal(k) {
    var s = S[k]; if (!s) { return '-'; }
    var v = s.v, meta = sub(k);
    if (Array.isArray(v)) { return '[' + v.slice(0, 10).map(function (x) { return typeof x === 'boolean' ? (x ? 1 : 0) : x; }).join(', ') + (v.length > 10 ? ', …' : '') + ']'; }
    if (v && typeof v === 'object') { if (Array.isArray(v.values)) { return '[' + v.values.slice(0, 10).join(', ') + (v.values.length > 10 ? ', …' : '') + ']'; } return JSON.stringify(v).slice(0, 120); }
    if (meta.map && meta.map[String(v)]) { return meta.map[String(v)][0] + ' (' + v + ')'; }
    return fmt(v, meta.dp) + (meta.unit ? ' ' + meta.unit : '');
  }

  /* ---------- live data tree ----------
     source 'subs':  each subscription, by its name split on w.sep (OPC UA node paths, Logix tag paths)
     source 'items': w.items [{ path, key }] and w.bits [{ path, key, names }] (decoded register blocks)
     source 'uns':   the MQTT Unified Namespace (area / device / metric)
     source 'mtc':   MTConnect observations (component / data item) */
  function leafFor(k, extra) {
    var s = S[k], meta = sub(k), v = s ? s.v : null, mp = meta.map && v != null ? meta.map[String(v)] : null;
    return Object.assign({ value: shortVal(k), valueHtml: mp ? K.pill(mp[0], { tone: toneOf(mp[0], mp[1]), dot: true, size: 'sm' }) : undefined, caption: s ? ago(s.at) : 'never' }, extra || {});
  }
  function treeItems(w) {
    var out = [];
    if (w.source === 'amr') { return amrTree(); }
    if (w.source === 'uns') {
      Object.keys(UNS).forEach(function (dn) { var d = UNS[dn]; Object.keys(d.m).forEach(function (mn) { var mv = d.m[mn]; out.push({ path: [K.humanize(d.area), dn].concat(mn.split('/')), leaf: { value: fmt(mv.v), caption: ago(mv.at), valueHtml: mv.q && mv.q !== 'GOOD' ? K.pill(String(mv.q), { tone: 'warning', size: 'sm' }) + ' ' + esc(fmt(mv.v)) : undefined } }); }); });
    } else if (w.source === 'mtc') {
      OBS.forEach(function (ob) {
        var comp = ob.componentName || K.humanize(ob.component || 'Device'), item = ob.name || ob.dataItemId;
        var leaf = ob.category === 'CONDITION'
          ? { valueHtml: K.pill(String(ob.value), { tone: ob.value === 'Normal' ? 'ok' : ob.value === 'Fault' ? 'error' : ob.value === 'Warning' ? 'warning' : 'neutral', dot: true, size: 'sm' }), caption: ob.type }
          : { value: ob.value == null ? 'UNAVAILABLE' : fmt(ob.value), caption: K.humanize(ob.type) };
        out.push({ path: [K.humanize(ob.category === 'CONDITION' ? 'Conditions' : ob.category === 'SAMPLE' ? 'Samples' : 'Events'), comp, item], leaf: leaf });
      });
    } else if (w.source === 'i3x') {
      /* the i3X object model: element (by w.names: ISA-95 path) / attribute / sub-attribute, quality on the element */
      Object.keys(I3X).sort().forEach(function (k) {
        var parts = k.split('.'), el = (w.names || {})[parts[0]] || parts[0], q = (S['q:' + parts[0]] || {}).v;
        out.push({ path: el.split('/').concat(parts.slice(1).map(function (p) { return K.humanize(p); })), leaf: leafFor(k, q && q !== 'Good' ? { caption: q } : null) });
      });
    } else if (w.source === 'items') {
      (w.items || []).forEach(function (it) { out.push({ path: it.path.split('/'), leaf: leafFor(it.key) }); });
      (w.bits || []).forEach(function (b) {
        var s = S[b.key], arr = s && s.v ? (s.v.values || s.v) : null;
        b.names.forEach(function (nm, i) { if (!nm) { return; } var on = Array.isArray(arr) ? !!arr[i] : null;
          out.push({ path: b.path.split('/').concat(nm), leaf: { valueHtml: on == null ? '-' : K.pill(on ? 'On' : 'Off', { tone: on ? ((b.alarm || []).indexOf(nm) >= 0 ? 'error' : 'ok') : 'neutral', variant: on ? 'soft' : 'dot', size: 'sm' }), caption: s ? ago(s.at) : 'never' } }); });
      });
    } else {
      Object.keys(C.subs || {}).forEach(function (k) {
        var srv = SUBS.filter(function (x) { return String(x.id).split('.').pop() === k; })[0];
        var name = (srv && srv.name) || sub(k).label || k;
        /* S7 symbolic names quote each part ("OEE"."Line"): the tree shows the bare names; w.rename relabels a folder
           (the Food Plant's PackML "Mirror" folder) */
        var segs = String(name).split(w.sep || '/').map(function (x) { x = x.replace(/"/g, '').trim(); return (w.rename || {})[x] || x; }).filter(Boolean);
        out.push({ path: segs, leaf: leafFor(k, { title: sub(k).label || name }) });
      });
    }
    return K.treeFromPaths(out);
  }

  /* ---------- render loop ---------- */
  function renderWidget(o) {
    var w = o.w, s = S[w.key] || {}, n = s.n, v = s.v, meta = sub(w.key);
    if (o.set) {
      var cap = ago(s.at);
      if (w.type === 'kpi' || w.type === 'counter') {
        if (w.type === 'counter' && s.hist && s.hist.length > 1) { var a = s.hist[0], z = s.hist[s.hist.length - 1]; if (z[0] > a[0]) { cap = fmt((z[1] - a[1]) / ((z[0] - a[0]) / 60000), 1) + ' / min · ' + cap; } }
        o.set({ value: fmt(v, w.dp != null ? w.dp : meta.dp), unit: w.unit || meta.unit, caption: esc(cap), sparkline: s.hist && s.hist.length > 1 ? K.sparkline(s.hist.slice(-40).map(function (p) { return p[1]; })) : '' });
      } else if (w.type === 'text') {
        /* text (MES time, VIN, alarm text): wraps to two lines, then ellipsizes with the full text as a tooltip */
        o.set({ value: v == null || v === '' ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v), size: 'sm', wrap: true, caption: esc(cap) });
      } else if (w.type === 'state') {
        var mp = (w.map || meta.map || {})[String(v)], label = mp ? mp[0] : v == null ? 'No data' : K.humanize(v), tone = v == null ? 'neutral' : toneOf(label, mp && mp[1]);
        o.set({ valueHtml: K.pill(label, { tone: tone, dot: true, size: 'lg' }), status: v == null ? null : tone, caption: esc((v == null ? '' : 'code ' + v + ' · ') + cap) });
      } else if (w.type === 'lamp') {
        var on = v === true || v === 1 || v === '1' || v === 'true' || v === 'TRUE', txt = v == null ? 'No data' : on ? (w.on || 'On') : (w.off || 'Off');
        var lt = v == null ? 'neutral' : on ? toneOf(txt, w.color) : 'offline';
        o.set({ valueHtml: K.pill(txt, { tone: lt, dot: true, size: 'lg', variant: on ? 'soft' : 'dot' }), status: on ? lt : null, caption: esc(cap) });
      }
      return;
    }
    var b = o.body;
    if (w.type === 'tree') { o.tree.set(treeItems(w)); return; }
    if (w.type === 'gauge') {
      b.innerHTML = K.angularGauge({ value: n, min: w.min, max: w.max, unit: w.unit, ranges: gaugeRanges(w), format: function (x) { return fmt(x, w.dp); } });
    } else if (w.type === 'trend') {
      var t = K.chartTheme();
      /* the body's content width (16 px padding each side); the first render, before layout, falls back to 640 */
      var bw = b.clientWidth ? b.clientWidth - 32 : 0;
      b.innerHTML = trendSvg(w.series.map(function (x) { return { key: x.key, step: x.step }; }), { h: w.h, span: w.span, min: w.min, max: w.max, w: bw || 640 })
        + '<div class="fz-legend">' + w.series.map(function (x, i) { var ss = S[x.key] || {}, c = t.series[i % t.series.length], dsh = DASH[i % 4];
          /* the legend swatch shows the line's dash too */
          var sw = dsh ? '<svg width="18" height="4" style="margin-right:6px;vertical-align:middle"><line x1="0" y1="2" x2="18" y2="2" stroke="' + c + '" stroke-width="2.5" stroke-dasharray="' + dsh + '"/></svg>' : '<i style="background:' + c + '"></i>';
          return '<span>' + sw + esc(x.label || sub(x.key).label || x.key) + ' <b>' + esc(fmt(ss.v, x.dp != null ? x.dp : sub(x.key).dp)) + '</b></span>'; }).join('') + '</div>';
    } else if (w.type === 'bits') {
      var arr = v && !Array.isArray(v) && v.values ? v.values : v;
      b.innerHTML = Array.isArray(arr) ? K.pillGroup(w.names.map(function (nm, i) {
        if (!nm) { return ''; }
        var bitOn = !!arr[i], alarm = (w.alarm || []).indexOf(nm) >= 0;
        return K.pill(nm, { tone: bitOn ? (alarm ? 'error' : 'ok') : 'neutral', variant: bitOn ? 'soft' : 'dot', size: 'sm', title: nm + (bitOn ? ' on' : ' off') });
      }).filter(Boolean)) : '<div class="fz-empty">Waiting for data</div>';
    } else if (w.type === 'uns') {
      var devs = Object.keys(UNS).sort();
      /* EntityCard per UNS device: title, area subtitle, message count pill, metric rows */
      b.innerHTML = devs.length ? '<div class="fz-grid" style="--fz-min:240px;--fz-cols:24">' + devs.map(function (dn) {
        var d = UNS[dn], ms = Object.keys(d.m).sort().slice(0, w.max || 7);
        return '<div class="fz-card" style="padding:16px"><div style="display:flex;align-items:flex-start;gap:12px"><div style="min-width:0;flex:1"><div style="font-size:16px;font-weight:500;line-height:1.3">' + esc(dn) + '</div><div class="fz-supporting">' + esc(K.humanize(d.area)) + ' · ' + ago(d.at) + '</div></div>'
          + K.pill(String(d.count), { tone: 'info', size: 'sm', title: d.count + ' messages' }) + '</div>'
          + '<dl class="fz-meta">' + ms.map(function (mn) { var mv = kv(d.m[mn].v); return '<dt title="' + esc(mn) + '">' + breakAtSlash(mn) + '</dt><dd title="' + esc(mv) + '">' + esc(mv) + '</dd>'; }).join('') + '</dl></div>';
      }).join('') + '</div>' : '<div class="fz-empty">Waiting for UNS messages</div>';
    } else if (w.type === 'conditions') {
      var cs = Array.isArray(v) ? v : [];
      b.innerHTML = v == null ? '<div class="fz-empty">Waiting for the first snapshot</div>' : cs.length
        ? cs.map(function (c) { return '<div style="display:flex;gap:8px;align-items:center;margin:4px 0">' + K.pill(c.level, { tone: c.level === 'Fault' ? 'error' : 'warning', dot: true }) + '<span class="fz-supporting">' + esc((c.type || '') + (c.nativeCode ? ' · ' + c.nativeCode : '') + (c.text ? ' · ' + c.text : '')) + '</span></div>'; }).join('')
        : K.pill('All conditions normal', { tone: 'ok', dot: true, size: 'lg' }) + '<div class="fz-caption" style="margin-top:6px">' + ago(s.at) + '</div>';
    } else if (w.type === 'progress') {
      /* a value against a range, as a bar: batch / cycle progress, fill level, utilisation */
      /* the bar runs the full card width; a "nn %" beside it only when it is the value itself (a 0-100 % scale), otherwise
         the scale goes in the caption, so the bar and the number never disagree (ABV 5.75 % on a 0-9 % scale) */
      var plo = w.min || 0, phi = w.max != null ? w.max : 100, pct = n == null ? 0 : Math.max(0, Math.min(100, 100 * (n - plo) / ((phi - plo) || 1)));
      var pu = w.unit || meta.unit || '', pdp = w.dp != null ? w.dp : meta.dp, isPct = pu === '%' && plo === 0 && phi === 100;
      var scale = isPct ? '' : 'scale ' + fmt(plo, pdp) + '–' + fmt(phi, pdp) + (pu ? ' ' + pu : '');
      b.innerHTML = '<div style="font-size:28px;font-weight:400;line-height:1.2;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(fmt(v, pdp) + (pu ? ' ' + pu : '')) + '">' + esc(fmt(v, pdp)) + ' <span class="fz-supporting">' + esc(pu) + '</span></div>'
        + '<div class="fz-bars"><div class="row" title="' + esc(fmt(v, pdp) + (pu ? ' ' + pu : '') + (scale ? ' on ' + scale : '')) + '"><div><i style="width:' + pct.toFixed(1) + '%"></i></div>' + (isPct ? '<b>' + esc(fmt(n == null ? null : Math.max(0, Math.min(100, n)), 0)) + ' %</b>' : '') + '</div></div>'
        + '<div class="fz-caption">' + esc([w.caption, scale, ago(s.at)].filter(Boolean).join(' · ')) + '</div>';
    } else if (w.type === 'heatmap') { heatmap(w, b, o.el);
    } else if (w.type === 'amrmap') { amrMap(w, b, o.el);
    } else if (w.type === 'amrrequest') { amrRequest(w, b, o.el);
    } else if (w.type === 'amrrobots') { amrRobots(b);
    } else if (w.type === 'amrmissions') { amrMissions(w, b);
    } else if (w.type === 'amralerts') { amrAlerts(b);
    } else if (w.type === 'amrevents') { amrEvents(b);
    } else if (/^site/.test(w.type)) { siteWidget(w, b);
    } else if (w.type === 'sparkplug') {
      var src = w.by === 'node' ? SPB.nodes : SPB.types, ks = Object.keys(src).sort(function (x, y) { return src[y] - src[x]; }).slice(0, 10), mx = ks.length ? src[ks[0]] : 1;
      b.innerHTML = ks.length ? '<div class="fz-bars">' + ks.map(function (k) { return '<div class="row"><span title="' + esc(k) + '">' + esc(k) + '</span><div><i style="width:' + (100 * src[k] / mx).toFixed(1) + '%"></i></div><b>' + src[k] + '</b></div>'; }).join('') + '</div>' : '<div class="fz-empty">Waiting for Sparkplug messages</div>';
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
    if (!H) { b.innerHTML = tabs + '<div class="fz-empty">Waiting for the first GPU snapshot (edge flow, every ' + (w.every || 5) + ' s)</div>'; bindTabs(b, el, w); return; }
    var racks = w.racks || 4, trays = w.trays || 18, per = w.perTray || 4, n = trays * per, cw = 11, ch = 26, gap = 4, L = 42, T = 18;
    var W2 = L + trays * (per * cw + gap), H2 = T + racks * (ch + 8) + 4;
    var vals = H.gpus[metric] || [], thr = H.gpus.thr || [];
    var s = '<svg class="hm" viewBox="0 0 ' + W2 + ' ' + H2 + '" width="100%">';
    for (var t = 0; t < trays; t++) { if (t % 3 === 0) { s += '<text class="hm-ax" x="' + (L + t * (per * cw + gap) + 2) + '" y="11">ct' + pad2(t + 1) + '</text>'; } }
    for (var r = 0; r < racks; r++) {
      var y = T + r * (ch + 8);
      s += '<text class="hm-ax hm-rk" x="0" y="' + (y + ch / 2 + 4) + '">R' + pad2(r + 1) + '</text>';
      for (var k = 0; k < n; k++) {
        var i = r * n + k, v = vals[i], tray = Math.floor(k / per), x = L + tray * (per * cw + gap) + (k % per) * cw, col = hmColor(metric, v);
        var tip = 'r' + pad2(r + 1) + '-ct' + pad2(tray + 1) + ' GPU ' + (k % per) + ': ' + (v == null ? 'no data (off the bus?)' : fmt(v, 0) + UNIT[metric]) + (thr[i] === 2 ? ' · THERMAL THROTTLE' : thr[i] === 1 ? ' · power capped' : '');
        s += '<rect x="' + x + '" y="' + y + '" width="' + (cw - 1.5) + '" height="' + ch + '" rx="2" fill="' + (col || 'transparent') + '"' + (col ? '' : ' stroke="#ef4444" stroke-dasharray="2 2"') + '><title>' + esc(tip) + '</title></rect>';
        if (thr[i] === 2) { s += '<rect x="' + (x + 1) + '" y="' + (y + 1) + '" width="' + (cw - 3.5) + '" height="' + (ch - 2) + '" rx="2" fill="none" stroke="var(--mes-text-primary)" stroke-width="1.4"/>'; }
      }
    }
    s += '</svg>';
    var leg = '<div class="fz-legend">' + HMCOL[metric].map(function (x) { return '<span><i style="background:' + x[1] + ';height:10px;width:14px"></i>' + x[0] + '</span>'; }).join('')
      + '<span><i style="background:transparent;outline:1.5px solid var(--mes-text-primary);height:10px;width:14px"></i>throttling</span><span><i style="background:transparent;outline:1.5px dashed #ef4444;height:10px;width:14px"></i>no data</span><span>' + ago(H.at) + '</span></div>';
    b.innerHTML = tabs + s + leg; bindTabs(b, el, w);
  }
  function bindTabs(b, el, w) { Array.prototype.forEach.call(b.querySelectorAll('.hmtabs button'), function (bt) { bt.onclick = function () { el.__metric = bt.getAttribute('data-m'); heatmap(w, b, el); }; }); }
  function widgetKeys(w) {
    if (w.type === 'heatmap') { return ['__hm']; } if (/^amr/.test(w.type)) { return ['__amr']; } if (/^site/.test(w.type)) { return ['__site', 'oat']; } return w.type === 'trend' ? w.series.map(function (x) { return x.key; }) : w.type === 'uns' ? ['__uns'] : w.type === 'sparkplug' ? ['__spb'] : [w.key]; }
  function frame() {
    if (C.kind === 'mtc' && Object.keys(S).filter(function (k) { return k.indexOf('v:') === 0; }).length !== dynCount) { buildTable(); }
    var d = dirty; dirty = {};
    Object.keys(W).forEach(function (id) {
      var o = W[id], ks = widgetKeys(o.w), hit = ks.some(function (k) { return d[k]; });
      if (o.w.type === 'tree') { if (!o.last || Date.now() - o.last > 1000) { o.last = Date.now(); renderWidget(o); } return; }
      if (hit || o.w.type === 'trend' || o.w.type === 'counter') { renderWidget(o); }
    });
    Object.keys(rowEls).forEach(function (k) {
      var tr = rowEls[k], s = S[k];
      if (d[k]) { tr.children[1].textContent = shortVal(k); tr.children[2].innerHTML = spark(k); tr.children[3].textContent = s ? s.count.toLocaleString() : '0'; }
      /* a retained topic (VDA 5050 connection, factsheet) is sent once when the publisher connects, not again while the page is open */
      tr.children[4].textContent = s ? ago(s.at) : sub(k).retained ? 'retained, not resent' : 'never';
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
        for (var i = 0; i < 4 && p; i++) { if (i < 2) { p.style.width = '100%'; p.style.flex = '1 1 auto'; } p.style.margin = '0'; p.style.padding = '0'; p = p.parentElement; }
      }
      var hgt = document.documentElement.scrollHeight;
      if (Math.abs(fe.offsetHeight - hgt) > 4) { fe.style.height = hgt + 'px'; }
    } catch (e) { /* cross-origin */ }
  }

  buildHeader(); buildHealth(); buildSections(); buildTableShell();
  root.appendChild(h('div', { class: 'foot', html: '<span>Inline web flows: ' + streams().map(function (st) { return esc(streamLabel(st)); }).join(' · ') + '</span><span>Fuuz native device subscription · ' + esc(C.device) + ' on ' + esc(C.gateway) + '</span>' }));
  Object.keys(W).forEach(function (id) { renderWidget(W[id]); });
  /* Starting values, read through the gateway by the same flow in seedOnly mode (the screen's seed form loads them
     after the page is up, so a slow device can't hold the screen); values the live stream already delivered win. Not counted as updates. */
  function applySeed(seed) {
    var t = Date.now();
    Object.keys(seed || {}).forEach(function (k) {
      if (S[k] && S[k].count) { return; }
      var raw0 = seed[k];
      if (raw0 && typeof raw0 === 'object') { var arr = raw0.registerValues || raw0.discreteInputs || raw0.coilValues || raw0.coils;   /* modbusReadCoil answers coilValues */ if (Array.isArray(arr)) { raw0 = { values: arr }; } }
      var v = unwrap(raw0);
      if (v && typeof v === 'object' && !Array.isArray(v) && 'value' in v) { v = v.value; }
      put(k, v, t); derive(k, raw0 && raw0.values ? raw0 : v, t); S[k].count = 0;
    });
  }
  applySeed(window.__SEED__);
  /* starting values (the seed form), health and live values all arrive through the bridge */
  startBridge();
  setInterval(frame, 500);
  setInterval(fit, 700); fit();
})();
