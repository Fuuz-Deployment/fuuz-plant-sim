/*
 * decode.js: one subscription message (or a device's starting values) -> rows for the native dashboard tab.
 *
 * ES5 only (var, no arrows, no template literals, no DataView): it runs inside Fuuz flow JavaScript nodes, in the
 * browser (the Screen flow that streams values) and on the server (the starting-value read in simsDeviceDashboard).
 * Globals: the browser flow sandbox (Fuuz main.js sandboxFn) exposes only String, Number, Array, Symbol, Math, RegExp,
 * Object, JSON and Error; isFinite, isNaN, parseFloat, Date and Infinity are undefined there, so none is used here.
 * The logic mirrors dashboards/page.js (unwrap, derive, MQTT UNS, MTConnect, AI data center, i3X), so the native tab
 * and the HTML tab read the same keys from the same messages.
 *
 *   NATIVE_DECODE(C, msg, stream)  -> [{ key, value }]      C: the device's native config (generic.mjs nativeCfg)
 *   NATIVE_SEED(C, seed)           -> [{ key, value }]      seed: { subscriptionKey: raw value read through the gateway }
 *   NATIVE_ROWS(C, pairs)          -> { rows, hist }        table rows (label, display value, number) and trend samples
 *   NATIVE_BATCH(C, msgs)          -> { rows, hist }        one message, or the array a Collect node emits, decoded into
 *                                                           one upsert: a row or sample that comes again keeps its last value
 */
var NATIVE_DECODE, NATIVE_SEED, NATIVE_ROWS, NATIVE_BATCH;
(function () {
  var HAS_JSON = typeof JSON !== 'undefined' && JSON && typeof JSON.parse === 'function';
  function isArr(x) { return !!x && typeof x === 'object' && typeof x.length === 'number' && typeof x.splice === 'function'; }
  function fin(n) { return n === n && n !== 1 / 0 && n !== -1 / 0; }
  function str(v) { return '' + v; }
  function floor(n) { return n - (n % 1 + 1) % 1; }
  function abs(n) { return n < 0 ? -n : n; }
  function pow2(e) { var r = 1, i; if (e >= 0) { for (i = 0; i < e; i++) { r *= 2; } } else { for (i = 0; i > e; i--) { r /= 2; } } return r; }
  function enc(v) {
    if (HAS_JSON) { return JSON.stringify(v); }
    if (v === null || typeof v !== 'object') { return typeof v === 'string' ? '"' + v + '"' : str(v); }
    var a = [], k; if (isArr(v)) { for (k = 0; k < v.length; k++) { a.push(enc(v[k])); } return '[' + a.join(',') + ']'; }
    for (k in v) { if (v.hasOwnProperty(k)) { a.push('"' + k + '":' + enc(v[k])); } } return '{' + a.join(',') + '}';
  }
  function num(v) { if (typeof v === 'number') { return fin(v) ? v : null; } if (typeof v === 'boolean') { return v ? 1 : 0; } if (typeof v === 'string' && v.replace(/\s/g, '') !== '' && fin(+v)) { return +v; } return null; }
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
  function parse(v) {
    if (typeof v !== 'string') { return v; }
    var s = v.replace(/^\s+|\s+$/g, '');
    if (s === 'true') { return true; }
    if (s === 'false') { return false; }
    if (s.charAt(0) === '{' || s.charAt(0) === '[') { if (!HAS_JSON) { return v; } try { return JSON.parse(s); } catch (e) { return v; } }
    var n = num(s); return n === null ? v : n;
  }
  function unwrap(v) {
    if (v && typeof v === 'object' && !(isArr(v))) {
      if ('parsedValue' in v || 'values' in v || 'message' in v) { return v; }
      if ('value' in v) { return parse(v.value); }
      if ('tagValue' in v) { return parse(v.tagValue); }
    }
    return v;
  }
  /* IEEE 754 single from two 16-bit words (hi first), without DataView */
  function f32(hi, lo) {
    var b = hi * 65536 + lo, sign = b >= 2147483648 ? -1 : 1, e = floor(b / 8388608) % 256, m = b % 8388608;
    if (e === 255) { return null; }
    return e === 0 ? sign * m * pow2(-149) : sign * (1 + m / 8388608) * pow2(e - 127);
  }
  function derive(C, key, v, out) {
    var ds = (C.derive || {})[key]; if (!ds) { return; }
    var arr = v && !(isArr(v)) && v.values ? v.values : v;
    if (arr && typeof arr === 'object' && !(isArr(arr)) && 'value' in arr) { arr = arr.value; }
    if (typeof arr === 'number') { arr = [arr]; }
    if (!(isArr(arr))) { return; }
    for (var j = 0; j < ds.length; j++) {
      var d = ds[j], x;
      if (d.float || d.i32 || (d.u32 && d.order)) {
        var cd = d.order ? d.order === 'cdab' : !!d.float, w0 = arr[d.i] & 0xFFFF, w1 = arr[d.i + 1] & 0xFFFF;
        var hi = cd ? w1 : w0, lo = cd ? w0 : w1;
        if (d.float) { x = f32(hi, lo); if (x !== null) { x = +x.toPrecision(7); } }
        else { x = hi * 65536 + lo; if (d.i32 && x >= 2147483648) { x -= 4294967296; } }
        if (d.scale && x !== null) { x = +(x * d.scale).toFixed(4); }
      }
      else if (d.bit != null) { x = !!arr[d.bit]; }
      else if (d.u32) { x = (arr[d.i] & 0xFFFF) * 65536 + (arr[d.i + 1] & 0xFFFF); }
      else if (d.bits) { x = []; for (var bi = 0; bi < d.bits; bi++) { x.push(!!(((arr[d.i] & 0xFFFF) >> bi) & 1)); } }
      else { x = arr[d.i]; if (d.invalid != null && (x & 0xFFFF) === d.invalid) { x = null; } else { if (d.signed && x > 32767) { x -= 65536; } if (d.scale) { x = +(x * d.scale).toFixed(4); } } }
      if (d.map) { x = d.map[str(x)] != null ? d.map[str(x)] : x; }
      if (d.noneIf) { var all0 = true; for (var z = 0; z < d.noneIf.length; z++) { if (arr[d.noneIf[z]]) { all0 = false; } } if (all0) { x = d.none != null ? d.none : null; } }
      out.push({ key: d.key, value: x });
    }
  }
  function mqtt(C, key, v, out) {
    if (!v || !v.topic) { return; }
    if (C.uns && key === C.uns.key) {
      var parts = str(v.topic).split('/'), base = (C.uns.prefix || 'acme/detroit').split('/').length;
      var pv = v.parsedValue; if (pv === undefined && typeof v.message === 'string') { pv = parse(v.message); }
      var val = pv && typeof pv === 'object' && 'value' in pv ? pv.value : pv;
      out.push({ key: 'uns:' + parts.slice(base).join('/'), value: val });
    }
  }
  /* AMR fleet (VDA 5050 + fleet manager): the fleet manager's kpi message, every number as k:<field> */
  function amr(C, v, out) {
    if (!v || !v.topic) { return; }
    var fp = C.amrFleet || 'acme/columbus-dc/fleet';
    if (str(v.topic) !== fp + '/kpi') { return; }
    var j = v.parsedValue; if ((!j || typeof j !== 'object') && typeof v.message === 'string') { j = parse(v.message); }
    if (!j || typeof j !== 'object' || isArr(j)) { return; }
    for (var f in j) { if (j.hasOwnProperty(f) && typeof j[f] === 'number' && fin(j[f])) { out.push({ key: 'k:' + f, value: j[f] }); } }
  }
  function body(m) { return m && m.body && typeof m.body === 'object' ? m.body : m; }
  function mtc(m, out) {
    var s = body(m); if (!s || typeof s !== 'object') { return; }
    var ks = ['availability', 'execution', 'controllerMode', 'emergencyStop', 'program', 'partCount', 'device', 'agentVersion'];
    for (var i = 0; i < ks.length; i++) { if (s[ks[i]] !== undefined) { out.push({ key: ks[i], value: s[ks[i]] }); } }
    var c = s.conditions || []; out.push({ key: 'conditions', value: c.length ? c.length + ' active' : 'Normal' });
    out.push({ key: 'condList', value: c });
    var vals = s.values || {}; for (var k in vals) { if (vals.hasOwnProperty(k)) { out.push({ key: 'v:' + k, value: vals[k] }); } }
  }
  function aidc(C, sub, m, out) {
    var s = body(m); if (!s || typeof s !== 'object') { return; }
    var sm = s.summary || {}; for (var k in sm) { if (sm.hasOwnProperty(k)) { out.push({ key: 'g:' + k, value: sm[k] }); } }
    /* the heat map: one temperature and one throttle state per GPU */
    if (s.gpus && isArr(s.gpus.temp)) { out.push({ key: 'g:temps', value: s.gpus.temp }); out.push({ key: 'g:thr', value: isArr(s.gpus.thr) ? s.gpus.thr : [] }); }
    out.push({ key: 'g:status', value: s.status || (s.error ? 'unreachable' : '?') });
    out.push({ key: sub || 'gpu', value: sm.gpusReporting != null ? sm.gpusReporting + ' GPUs · ' + sm.powerKw + ' kW · max ' + sm.tempMax + ' °C' : (s.status || 'no data') });
  }
  function i3x(sub, m, out) {
    var s = body(m); if (!s || typeof s !== 'object') { return; }
    var vals = s.values || {}, n = 0; for (var k in vals) { if (vals.hasOwnProperty(k)) { out.push({ key: k, value: vals[k] }); n++; } }
    var ql = s.quality || {}, bad = 0; for (var a in ql) { if (ql.hasOwnProperty(a)) { out.push({ key: 'q:' + a, value: ql[a] }); if (ql[a] !== 'Good') { bad++; } } }
    out.push({ key: sub || 'snapshot', value: s.status === 'ok' ? n + ' values · ' + (bad ? bad + ' not Good' : 'all Good') : (s.status || 'no data') });
  }
  /* which stream a message came from: its topic names the device and, for HTTP endpoints, the subscription */
  function streamOf(C, topic) {
    var ss = C.streams || [];
    for (var i = 0; i < ss.length; i++) {
      var st = ss[i];
      if (st.subKey && topic.indexOf('.sims.' + st.device + '.' + st.subKey) >= 0) { return st; }
      if (!st.subKey && topic.indexOf('.' + st.device + '.') >= 0) { return st; }
    }
    return null;
  }

  NATIVE_DECODE = function (C, ev) {
    var out = [];
    var m = ev && ev.body !== undefined && ev.topic === undefined ? ev.body : ev;
    if (typeof m === 'string') { m = parse(m); }
    var topic = str((m && (m.routingKey || m.topic)) || (ev && (ev.routingKey || ev.topic)) || '');
    var val = m && typeof m === 'object' && 'value' in m ? parse(m.value) : (m && m.payload !== undefined ? m.payload : m);
    var key = topic.split('.').pop();
    var st = streamOf(C, topic);
    var kind = (st && st.kind) || C.kind;
    if (kind === 'mtc') { mtc(val, out); return out; }
    if (kind === 'aidc') { aidc(C, st && st.subKey, val, out); return out; }
    if (kind === 'i3x') { i3x(st && st.subKey, val, out); return out; }
    if (!key) { return out; }
    var v = unwrap(val);
    /* a JSON message (Open Protocol results): every field as <prefix><field> */
    var fp = (C.flatten || {})[key];
    if (fp !== undefined) {
      if (typeof v === 'string') { var opr = opResult(v); if (opr && opr.skip) { return out; } if (opr) { v = opr; } }
      var o =v && typeof v === 'object' && v.data && typeof v.data === 'object' && !isArr(v.data) ? v.data : v;
      if (o && typeof o === 'object' && !isArr(o)) { for (var f in o) { if (o.hasOwnProperty(f)) { out.push({ key: fp + f, value: o[f] }); } } out.push({ key: key, value: o.mid ? 'MID ' + o.mid + (o.tighteningId ? ' · #' + o.tighteningId : '') : 'message' }); return out; }
    }
    out.push({ key: key, value: kind === 'mqtt' ? (v && v.topic ? v.topic : v) : v });
    derive(C, key, val, out);
    if (kind === 'mqtt') { mqtt(C, key, val, out); }
    if (kind === 'amr') { amr(C, val, out); }
    return out;
  };

  NATIVE_SEED = function (C, seed) {
    var out = [];
    for (var k in seed || {}) {
      if (!seed.hasOwnProperty(k)) { continue; }
      var raw0 = seed[k];
      if (raw0 && typeof raw0 === 'object') { var arr = raw0.registerValues || raw0.discreteInputs || raw0.coilValues || raw0.coils;   /* modbusReadCoil answers coilValues */ if (isArr(arr)) { raw0 = { values: arr }; } }
      var v = unwrap(raw0);
      if (v && typeof v === 'object' && !(isArr(v)) && 'value' in v) { v = v.value; }
      out.push({ key: k, value: v });
      derive(C, k, raw0 && raw0.values ? raw0 : v, out);
    }
    return out;
  };

  function show(meta, v) {
    if (v === null || v === undefined) { return '—'; }
    if (meta && meta.map && meta.map[str(v)] != null) { return meta.map[str(v)]; }
    if (typeof v === 'boolean') { return v ? 'TRUE' : 'FALSE'; }
    if (isArr(v)) { for (var oi = 0; oi < v.length; oi++) { if (v[oi] && typeof v[oi] === 'object') { return v.length + (v.length === 1 ? ' item' : ' items'); } } return v.length > 12 ? v.length + ' values' : v.join(', '); }
    if (typeof v === 'object' && isArr(v.values)) { return v.values.length + ' registers'; }
    if (typeof v === 'object') { var s = enc(v); return s.length > 120 ? s.slice(0, 117) + '…' : s; }
    var n = num(v);
    if (n === null) { return str(v); }
    var dp = meta && meta.dp != null ? meta.dp : (abs(n) >= 1000 || n % 1 === 0 ? 0 : abs(n) >= 100 ? 1 : 2);
    return n.toFixed(dp) + (meta && meta.unit ? ' ' + meta.unit : '');
  }
  /* no Date in the flow sandbox: the JSONata node after this one stamps rows (updated) and samples (id slot, ms) */
  NATIVE_ROWS = function (C, pairs) {
    var rows = [], hist = [], seen = {};
    for (var i = pairs.length - 1; i >= 0; i--) {
      var p = pairs[i]; if (seen[p.key]) { continue; } seen[p.key] = 1;
      var meta = (C.labels || {})[p.key] || {}, n = typeof p.value === 'boolean' ? (p.value ? 1 : 0) : num(p.value);
      var row = { id: p.key, key: p.key, tag: meta.label || p.key, value: show(meta, p.value), state: meta.map && meta.map[str(p.value)] != null ? meta.map[str(p.value)] : (typeof p.value === 'object' ? show(meta, p.value) : str(p.value)), num: n };
      /* the code behind a mapped state (the tiles' "code 3" caption), and lists as JSON (bit grids, conditions, heat map) */
      if (p.value !== null && p.value !== undefined && typeof p.value !== 'object') { row.raw = str(p.value); }
      var lst = isArr(p.value) ? p.value : (p.value && typeof p.value === 'object' && isArr(p.value.values) ? p.value.values : null);
      if (lst) { row.list = enc(lst); }
      rows.push(row);
      if ((C.trend || {})[p.key]) { hist.push({ k: p.key, v: n, s: meta.map && meta.map[str(p.value)] != null ? meta.map[str(p.value)] : str(p.value) }); }
    }
    /* a message-rate trend (layout key __rate): one sample per message, named by the keys it carried, so the chart
       can count messages per second from the history table (generic.mjs rateRows); one per key per second at most */
    if ((C.trend || {}).__rate && pairs.length) {
      var ks = []; for (var k in seen) { if (seen.hasOwnProperty(k)) { ks.push(k); } }
      hist.push({ k: '__msg:' + ks.sort().join('|'), v: 1, s: '' });
    }
    return { rows: rows, hist: hist };
  };

  NATIVE_BATCH = function (C, msgs) {
    if (!isArr(msgs)) { return NATIVE_ROWS(C, NATIVE_DECODE(C, msgs)); }
    var rows = [], hist = [], ri = {}, hi = {};
    for (var i = 0; i < msgs.length; i++) {
      var r = NATIVE_ROWS(C, NATIVE_DECODE(C, msgs[i])), j;
      for (j = 0; j < r.rows.length; j++) { var w = r.rows[j]; if (ri.hasOwnProperty(w.id)) { rows[ri[w.id]] = w; } else { ri[w.id] = rows.length; rows.push(w); } }
      for (j = 0; j < r.hist.length; j++) { var h = r.hist[j]; if (hi.hasOwnProperty(h.k)) { hist[hi[h.k]] = h; } else { hi[h.k] = hist.length; hist.push(h); } }
    }
    return { rows: rows, hist: hist };
  };
})();
