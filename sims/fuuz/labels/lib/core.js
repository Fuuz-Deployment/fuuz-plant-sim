/*
 * core.js: the label logic shared by the Fuuz flows (inlined into JavaScript nodes), the screen (bundled as
 * /labelCore.js) and the tests (loaded with new Function). ES5 only: the Fuuz flow JavaScript sandbox has no
 * Map, Set, Date, parseInt, parseFloat or isFinite, and the browser flow sandbox has fewer globals still.
 *
 *   LABEL_CORE.placeholders(template)               -> ["lot", "sku", ...] in order of first use
 *   LABEL_CORE.merge(template, values, formats)     -> { zpl, missing, used }   ZPL with every {{name}} filled
 *   LABEL_CORE.formatValue(v, format)               -> string | null            null = no value
 *   LABEL_CORE.gs1Check(digits)                     -> "7"                      GS1 mod-10 check digit
 *   LABEL_CORE.normalizeSignal(msg, device, nowIso) -> event                    one device subscription message
 *   LABEL_CORE.decodeWords(words, spec)             -> { field: value }         Modbus register block -> fields
 *   LABEL_CORE.mqttMatch(filter, topic)             -> bool                     MQTT topic filter (+ and #)
 *   LABEL_CORE.planJobs(designs, event, lastRenders, lastAuto) -> { jobs, skipped }   which labels this event prints
 *   LABEL_CORE.normalizeDesign(input)               -> { ok, errors, design }   what the save stores
 *
 * Placeholders are {{name}} (or {{{name}}}, the Label Designer's form); name is letters, digits, _ and dots.
 * Inside a ^FD field a value is hex-escaped under ^FH (inserted when the field has none), so a ^ or ~ in the
 * data can never end the field or start a printer command. Literal text of that field is escaped the same way.
 */
var LABEL_CORE = (function () {
  var PH = /\{\{\{?\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*\}?\}\}/g;
  var ENGINE = 'zpl-handlebars';

  function isArr(x) { return Object.prototype.toString.call(x) === '[object Array]'; }
  function isObj(x) { return !!x && typeof x === 'object' && !isArr(x); }
  function fin(n) { return typeof n === 'number' && n === n && n !== 1 / 0 && n !== -1 / 0; }
  function num(v) {
    if (typeof v === 'number') { return fin(v) ? v : null; }
    if (typeof v === 'string' && /^\s*-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(v)) { return +v; }
    return null;
  }
  function str(v) { return v === null || v === undefined ? '' : '' + v; }
  function trim(s) { return str(s).replace(/^\s+|\s+$/g, ''); }
  function hex2(c) { var h = c.toString(16).toUpperCase(); return h.length < 2 ? '0' + h : h; }

  function placeholders(tpl) {
    var out = [], seen = {}, m;
    var re = new RegExp(PH.source, 'g');
    while ((m = re.exec(str(tpl))) !== null) { if (!seen[m[1]]) { seen[m[1]] = 1; out.push(m[1]); } }
    return out;
  }

  /* GS1 mod-10 check digit of a digit string (GTIN, SSCC without its check digit) */
  function gs1Check(digits) {
    var d = str(digits).replace(/\D/g, ''), sum = 0, w = 3;
    for (var i = d.length - 1; i >= 0; i--) { sum += (d.charCodeAt(i) - 48) * w; w = w === 3 ? 1 : 3; }
    return '' + ((10 - sum % 10) % 10);
  }

  function pad(s, n, c) { s = str(s); while (s.length < n) { s = c + s; } return s; }

  /* formats: upper | lower | digits:N (zero-pad to N digits) | max:N (cut to N characters) | gs1 (append the GS1
     check digit of the digits after the last ')') | fixed:N (N decimals) | int. Several separated by |, applied left to right. */
  function formatValue(v, format) {
    if (v === null || v === undefined) { return null; }
    var s;
    if (typeof v === 'number') { s = fin(v) ? '' + v : null; }
    else if (typeof v === 'boolean') { s = v ? 'true' : 'false'; }
    else if (typeof v === 'object') { s = JSON.stringify(v); }
    else { s = '' + v; }
    if (s === null) { return null; }
    var fs = trim(format) ? trim(format).split('|') : [];
    for (var i = 0; i < fs.length; i++) {
      var f = trim(fs[i]), arg = f.indexOf(':') > 0 ? +f.slice(f.indexOf(':') + 1) : null, name = f.indexOf(':') > 0 ? f.slice(0, f.indexOf(':')) : f;
      if (name === 'upper') { s = s.toUpperCase(); }
      else if (name === 'lower') { s = s.toLowerCase(); }
      else if (name === 'digits') { s = pad(s.replace(/\D/g, ''), arg || 0, '0'); if (arg && s.length > arg) { s = s.slice(s.length - arg); } }
      else if (name === 'max') { s = s.slice(0, arg || s.length); }
      else if (name === 'gs1') { s = s + gs1Check(s.lastIndexOf(')') >= 0 ? s.slice(s.lastIndexOf(')') + 1) : s); }
      else if (name === 'fixed') { var n = num(s); if (n !== null) { s = n.toFixed(arg || 0); } }
      else if (name === 'int') { var k = num(s); if (k !== null) { s = '' + Math.round(k); } }
    }
    return s;
  }

  /* hex-escape for a field under ^FH<ind>: the indicator itself, ^ and ~; line breaks become spaces */
  function escapeField(s, ind) {
    var out = '', t = str(s).replace(/[\r\n]+/g, ' ');
    for (var i = 0; i < t.length; i++) {
      var ch = t.charAt(i);
      out += (ch === ind || ch === '^' || ch === '~') ? ind + hex2(ch.charCodeAt(0)) : ch;
    }
    return out;
  }
  /* outside ^FD (e.g. ^PQ{{copies}}) a value may not carry printer command characters at all */
  function scrub(s) { return str(s).replace(/[\^~\r\n]/g, ''); }

  function lookup(values, name) {
    if (!isObj(values)) { return undefined; }
    if (Object.prototype.hasOwnProperty.call(values, name)) { return values[name]; }
    var parts = name.split('.'), cur = values;
    for (var i = 0; i < parts.length; i++) { if (!isObj(cur) || !Object.prototype.hasOwnProperty.call(cur, parts[i])) { return undefined; } cur = cur[parts[i]]; }
    return cur;
  }

  /* values: { name: value }; formats: { name: format } (optional). Missing = undefined, null or "". */
  function merge(template, values, formats) {
    var tpl = str(template), missing = [], used = [], seenM = {}, seenU = {};
    function valueOf(name) {
      var f = isObj(formats) ? formats[name] : null;
      var v = formatValue(lookup(values, name), f);
      if (!seenU[name]) { seenU[name] = 1; used.push(name); }
      if (v === null || v === '') { if (!seenM[name]) { seenM[name] = 1; missing.push(name); } return ''; }
      return v;
    }
    /* 1. fields: ^FD ... ^FS (or up to the next ^ when ^FS is missing) */
    var out = '', i = 0, re = /\^FD/g, m;
    while ((m = re.exec(tpl)) !== null) {
      var start = m.index, dataStart = start + 3;
      var end = tpl.indexOf('^', dataStart);
      if (end < 0) { end = tpl.length; }
      var data = tpl.slice(dataStart, end);
      var before = tpl.slice(i, start);
      if (!new RegExp(PH.source).test(data)) { out += before + '^FD' + data; i = end; re.lastIndex = end; continue; }
      /* the ^FH in effect for this field: one written since the last ^FS / ^FO / ^FT */
      var field = before, lastSep = Math.max(field.lastIndexOf('^FS'), field.lastIndexOf('^FO'), field.lastIndexOf('^FT'));
      var head = lastSep >= 0 ? field.slice(lastSep) : field;
      var fh = /\^FH(.?)/.exec(head), ind = '_';
      if (fh) { ind = fh[1] && fh[1] !== '^' ? fh[1] : '_'; }
      var merged = '', j = 0, pm, pre = new RegExp(PH.source, 'g');
      while ((pm = pre.exec(data)) !== null) {
        merged += escapeField(data.slice(j, pm.index), ind) + escapeField(valueOf(pm[1]), ind);
        j = pm.index + pm[0].length;
      }
      merged += escapeField(data.slice(j), ind);
      out += before + (fh ? '' : '^FH' + ind) + '^FD' + merged;
      i = end; re.lastIndex = end;
    }
    out += tpl.slice(i);
    /* 2. anything left outside fields */
    out = out.replace(new RegExp(PH.source, 'g'), function (all, name) { return scrub(valueOf(name)); });
    return { zpl: out, missing: missing, used: used };
  }

  /* ---------------------------------------------------------------- signals */

  function parse(v) {
    if (typeof v !== 'string') { return v; }
    var s = trim(v);
    if (s === 'true') { return true; }
    if (s === 'false') { return false; }
    if (s.charAt(0) === '{' || s.charAt(0) === '[') { try { return JSON.parse(s); } catch (e) { return v; } }
    var n = num(s);
    return n === null ? v : n;
  }

  /*
   * One device subscription message -> the event the label bindings read:
   *   { device, subscription, routingKey, topic, value, payload, words, receivedAt }
   * Shapes seen from the Fuuz gateway (fuuz/native/decode.js): { topic: <routing key>, value } with value a string or
   * an object; MQTT { topic, message, parsedValue }; Modbus blocks as an array of words or { values: [...] };
   * OPC UA / PLC tags { value } or { tagValue }. The routing key ends in the subscription key
   * (...deviceSubscription.<driverType>.<driver>.<device>.<gateway>.<subscriptionType>.sims.<device>.<key>).
   */
  function normalizeSignal(msg, device, nowIso) {
    var m = msg;
    if (typeof m === 'string') { m = parse(m); }
    if (isObj(m) && m.body !== undefined && m.topic === undefined && m.routingKey === undefined) { m = m.body; }
    var routingKey = str(isObj(m) ? (m.routingKey || m.topic) : '');
    var raw = isObj(m) ? ('value' in m ? m.value : (m.payload !== undefined ? m.payload : m)) : m;
    raw = parse(raw);
    var ev = { device: device || null, subscription: null, routingKey: routingKey || null, topic: null, value: null, payload: null, words: null, receivedAt: nowIso || null };
    if (routingKey) { ev.subscription = routingKey.split('.').pop(); }
    /* MQTT: the broker topic and the JSON payload */
    if (isObj(raw) && typeof raw.topic === 'string' && ('message' in raw || 'parsedValue' in raw || 'payload' in raw)) {
      ev.topic = raw.topic;
      var pv = raw.parsedValue !== undefined ? raw.parsedValue : parse(raw.message !== undefined ? raw.message : raw.payload);
      ev.payload = pv;
      ev.value = isObj(pv) && 'value' in pv ? pv.value : pv;
      return ev;
    }
    if (isObj(raw) && isArr(raw.values)) { ev.words = raw.values; ev.value = raw.values; ev.payload = raw; return ev; }
    if (isArr(raw)) { ev.words = raw; ev.value = raw; ev.payload = raw; return ev; }
    if (isObj(raw) && 'tagValue' in raw) { ev.payload = raw; ev.value = parse(raw.tagValue); return ev; }
    if (isObj(raw) && 'value' in raw) { ev.payload = raw; ev.value = parse(raw.value); return ev; }
    ev.payload = raw;
    ev.value = raw;
    return ev;
  }

  /* spec: [{ name, at, type: u16|i16|u32|i32|f32|string|bool, length (characters), wordOrder: lowFirst|highFirst, scale }] */
  function f32(hi, lo) {
    var b = hi * 65536 + lo, sign = b >= 2147483648 ? -1 : 1, e = Math.floor(b / 8388608) % 256, mm = b % 8388608;
    if (e === 255) { return null; }
    var v = e === 0 ? mm * Math.pow(2, -149) : (1 + mm / 8388608) * Math.pow(2, e - 127);
    return sign * v;
  }
  function decodeWords(words, spec) {
    var out = {};
    if (!isArr(words) || !isArr(spec)) { return out; }
    for (var i = 0; i < spec.length; i++) {
      var s = spec[i], at = +s.at || 0, w = function (k) { var x = num(words[at + k]); return x === null ? 0 : x & 0xFFFF; }, v = null;
      var hiFirst = s.wordOrder === 'highFirst';
      var lo = hiFirst ? w(1) : w(0), hi = hiFirst ? w(0) : w(1);
      if (at >= words.length) { out[s.name] = null; continue; }
      if (s.type === 'u16') { v = w(0); }
      else if (s.type === 'i16') { v = w(0) > 32767 ? w(0) - 65536 : w(0); }
      else if (s.type === 'u32') { v = hi * 65536 + lo; }
      else if (s.type === 'i32') { v = hi * 65536 + lo; if (v >= 2147483648) { v -= 4294967296; } }
      else if (s.type === 'f32') { v = f32(hi, lo); if (v !== null) { v = +v.toFixed(4); } }
      else if (s.type === 'bool') { v = w(0) !== 0; }
      else if (s.type === 'string') {
        var t = '', n = +s.length || 2;
        for (var k = 0; k < Math.ceil(n / 2); k++) { var word = w(k); t += String.fromCharCode(word >> 8) + String.fromCharCode(word & 255); }
        v = t.slice(0, n).replace(/\u0000+$/, '').replace(/\s+$/, '');
      }
      if (typeof v === 'number' && s.scale) { v = +(v * s.scale).toFixed(4); }
      out[s.name] = v;
    }
    return out;
  }

  function mqttMatch(filter, topic) {
    var f = str(filter).split('/'), t = str(topic).split('/');
    for (var i = 0; i < f.length; i++) {
      if (f[i] === '#') { return true; }
      if (i >= t.length) { return false; }
      if (f[i] !== '+' && f[i] !== t[i]) { return false; }
    }
    return f.length === t.length;
  }

  function getPath(obj, path) {
    if (!trim(path)) { return obj; }
    var parts = trim(path).split('.'), cur = obj;
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined) { return undefined; }
      cur = cur[parts[i]];
    }
    return cur;
  }

  /* keyPath may list several paths separated by commas: the key is then the list of their values */
  function keyOf(e, path) {
    var ps = str(path || 'value').split(',');
    if (ps.length === 1) { return getPath(e, trim(ps[0])); }
    var out = [], any = false;
    for (var i = 0; i < ps.length; i++) { var v = getPath(e, trim(ps[i])); if (v !== undefined && v !== null && v !== '') { any = true; } out.push(v === undefined ? null : v); }
    return any ? out : undefined;
  }

  /* a device function answer (e.g. plcReadTags) -> { field: value } by the trigger's read.fields { field: tag }.
     Accepts [{ tag, value }], [value, ...] in request order, { tag: value } and { values: [...] }. */
  function readFields(resp, read) {
    var out = {}, map = isObj(read) && isObj(read.fields) ? read.fields : {}, req = isObj(read) && isArr(read.request) ? read.request : [];
    var r = isObj(resp) && 'response' in resp ? resp.response : resp;
    if (isObj(r) && isArr(r.values)) { r = r.values; }
    if (isObj(r) && isArr(r.tags)) { r = r.tags; }
    var byTag = {};
    if (isArr(r)) {
      for (var i = 0; i < r.length; i++) {
        var x = r[i];
        if (isObj(x) && (x.tag !== undefined || x.name !== undefined)) { byTag[str(x.tag !== undefined ? x.tag : x.name)] = parse('value' in x ? x.value : x.tagValue); }
        else if (req[i]) { byTag[str(req[i].tag)] = parse(isObj(x) && 'value' in x ? x.value : x); }
      }
    } else if (isObj(r)) { for (var k in r) { if (Object.prototype.hasOwnProperty.call(r, k)) { byTag[k] = parse(isObj(r[k]) && 'value' in r[k] ? r[k].value : r[k]); } } }
    for (var f in map) { if (Object.prototype.hasOwnProperty.call(map, f)) { out[f] = byTag[map[f]] === undefined ? null : byTag[map[f]]; } }
    return out;
  }

  /* does this design's trigger take this event? -> the event with its decoded fields, or a reason it does not */
  function matchTrigger(tr, ev) {
    if (!isObj(tr) || !tr.device) { return { ok: false, reason: 'no trigger' }; }
    if (tr.device !== ev.device) { return { ok: false, reason: 'other device' }; }
    if (tr.subscription && ev.subscription && tr.subscription !== ev.subscription) { return { ok: false, reason: 'other subscription' }; }
    if (tr.topicFilter) {
      if (!ev.topic) { return { ok: false, reason: 'not an MQTT message' }; }
      if (!mqttMatch(tr.topicFilter, ev.topic)) { return { ok: false, reason: 'topic does not match ' + tr.topicFilter }; }
    }
    var e = JSON.parse(JSON.stringify(ev));
    e.fields = isArr(tr.decode) && isArr(ev.words) ? decodeWords(ev.words, tr.decode) : (isObj(ev.payload) ? ev.payload : {});
    return { ok: true, event: e };
  }

  /*
   * designs: [{ id, name, active, versionId, deploymentId, design }]; lastRenders: { designId: event of its last label }.
   * Trigger modes:
   *   change  print when the value at keyPath differs from the last printed label's (a posting number, a VIN)
   *   everyN  print when the counter at countPath crosses a multiple of everyN since the last label (or was reset).
   *           The gateway's messages run in parallel and arrive out of order, so several runs can see the same last label.
   *           Each job therefore carries claim, an id made of the design, the counter's epoch and the block (count / N):
   *           labelsPrint records the label under that id before it prints, and only one run can. A counter a little
   *           below the last label is a late message; one more than 10 blocks below was reset and starts a new epoch.
   *   always  print on every matching message
   * The first message after a design is created prints (there is no last label to compare with).
   *
   * A design stops by itself after stopAfter labels from the production signal (stopLimit), so a flow nobody watches
   * does not print and store labels for weeks. Each label's history record carries auto = { versionId, n }, the count since the
   * design's version was deployed: saving the design deploys a new version, and it prints again.
   * lastAuto: { designId: auto of its last label from a signal }, with count and epoch for everyN.
   */
  var STOP_AFTER = 500;
  /* 0 = never. A design that acknowledges the PLC never stops unless told to: the machine waits for that answer. */
  function stopLimit(tr) {
    var t = isObj(tr) ? tr : {}, x = t.stopAfter === '' ? null : num(t.stopAfter);
    if (x !== null && x >= 0) { return Math.floor(x); }
    return isObj(t.ack) && t.ack.functionId ? 0 : STOP_AFTER;
  }
  /* labels this design's deployed version already printed from the signal */
  function autoCount(auto, versionId) {
    return isObj(auto) && (auto.versionId || null) === (versionId || null) ? Math.max(0, Math.floor(num(auto.n) || 0)) : 0;
  }
  /* of a design's recent labels (newest first), the auto that is furthest: labels are recorded out of order, so the newest
     record is not always the last label. Labels of the deployed version win; without any, the newest one tells the count. */
  function furthestAuto(autos, versionId) {
    var best = null;
    for (var i = 0; i < (autos || []).length; i++) {
      var a = autos[i];
      if (!isObj(a) || (a.versionId || null) !== (versionId || null)) { continue; }
      var de = best ? (num(a.epoch) || 0) - (num(best.epoch) || 0) : 1;
      if (de > 0 || (de === 0 && (num(a.n) || 0) > (num(best.n) || 0))) { best = a; }
    }
    return best || (autos || [])[0] || null;
  }
  function planJobs(designs, ev, lastRenders, lastAuto) {
    var jobs = [], skipped = [];
    for (var i = 0; i < (designs || []).length; i++) {
      var d = designs[i], dz = d.design || {}, tr = dz.trigger;
      if (d.active === false) { continue; }
      if (!isObj(tr) || !tr.device || tr.enabled === false) { continue; }
      var m = matchTrigger(tr, ev);
      if (!m.ok) { if (tr.device === ev.device) { skipped.push({ designId: d.id, reason: m.reason }); } continue; }
      var e = m.event, last = isObj(lastRenders) ? lastRenders[d.id] : null, mode = tr.mode || 'change', why = null, claim = null, epoch = 0, step = 1;
      if (mode === 'change') {
        var key = keyOf(e, tr.keyPath);
        if (key === null || key === undefined || key === '' || key === 0) { why = 'no key value at ' + (tr.keyPath || 'value'); }
        else if (last && JSON.stringify(keyOf(last, tr.keyPath)) === JSON.stringify(key)) { why = 'unchanged ' + (tr.keyPath || 'value'); }
        e.key = key;
      } else if (mode === 'everyN') {
        var c = num(getPath(e, tr.countPath || 'value')), n = Math.max(1, Math.floor(num(tr.everyN) || 1));
        var la = isObj(lastAuto) && isObj(lastAuto[d.id]) ? lastAuto[d.id] : null;
        var lc = la && num(la.count) !== null ? num(la.count) : last ? num(getPath(last, tr.countPath || 'value')) : null;
        var reset = c !== null && lc !== null && lc - c > 10 * n, block = Math.floor(c / n);
        if (c === null) { why = 'no count at ' + (tr.countPath || 'value'); }
        else if (lc !== null && !reset && block <= Math.floor(lc / n)) { why = 'count ' + c + ': next label at ' + (Math.floor(lc / n) + 1) * n; }
        e.count = c;
        /* labels since the one this run sees as the last: parallel runs see the same last label, but not the same block.
           After a longer jump (the flow was off, or a reset) the blocks in between were not printed. */
        if (c !== null && lc !== null && !reset && block - Math.floor(lc / n) <= 10) { step = Math.max(1, block - Math.floor(lc / n)); }
        epoch = Math.max(0, Math.floor(num(la && la.epoch) || 0)) + (reset ? 1 : 0);
        claim = d.id.replace(/^zplLabel_/, '') + '-e' + epoch + '-n' + n + '-' + block;
      }
      var limit = stopLimit(tr), made = autoCount(isObj(lastAuto) ? lastAuto[d.id] : null, d.versionId);
      var nth = made > 0 ? made + step : 1;
      if (!why && limit > 0 && (made >= limit || nth > limit)) { why = 'stopped after ' + Math.max(made, limit) + ' labels: save the design to print more'; }
      if (why) { skipped.push({ designId: d.id, reason: why }); continue; }
      jobs.push({ designId: d.id, designName: d.name, versionId: d.versionId || null, deploymentId: d.deploymentId || null,
        printerDeviceId: dz.printerDeviceId || null, copies: dz.copies || 1, event: e, claim: claim,
        auto: claim ? { versionId: d.versionId || null, n: nth, count: e.count, epoch: epoch } : { versionId: d.versionId || null, n: nth } });
    }
    return { jobs: jobs, skipped: skipped };
  }

  /* ---------------------------------------------------------------- designs */

  var DPMM = { 152: 6, 203: 8, 300: 12, 600: 24 };
  var NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

  /*
   * What a version stores (DocumentDesignVersion.design), in the Label Designer's engine (zpl-handlebars) with this
   * app's own keys: { engine, formatVersion, stock, template, bindings, samplePayload, site, productFamily, trigger,
   * printerDeviceId, copies, notes }. The page size lives in stock (dots) and in the DocumentDesign custom fields.
   */
  function normalizeDesign(input) {
    var errors = [], warnings = [], d = isObj(input) ? input : {};
    var name = trim(d.name);
    if (!name) { errors.push('name is required'); }
    if (name.length > 120) { errors.push('name is longer than 120 characters'); }
    var dpi = num(d.dpi) || 203;
    if (!DPMM[dpi]) { errors.push('dpi must be 152, 203, 300 or 600'); dpi = 203; }
    var wIn = num(d.widthIn), hIn = num(d.heightIn);
    if (!(wIn > 0 && wIn <= 12)) { errors.push('width must be between 0 and 12 in'); wIn = 4; }
    if (!(hIn > 0 && hIn <= 40)) { errors.push('height must be between 0 and 40 in'); hIn = 6; }
    var tpl = str(d.template);
    if (!/\^XA/.test(tpl) || !/\^XZ/.test(tpl)) { errors.push('the template must start a label with ^XA and end it with ^XZ'); }
    var names = placeholders(tpl), bindings = [], seen = {};
    var inB = isArr(d.bindings) ? d.bindings : [];
    for (var i = 0; i < inB.length; i++) {
      var b = inB[i] || {}, bn = trim(b.name);
      if (!NAME.test(bn)) { errors.push('placeholder name "' + bn + '" is not letters, digits, _ and dots'); continue; }
      if (seen[bn]) { errors.push('placeholder ' + bn + ' is mapped twice'); continue; }
      seen[bn] = 1;
      var x = { name: bn, path: trim(b.path) || bn, sample: b.sample === undefined || b.sample === null ? '' : str(b.sample), description: str(b.description) };
      if (trim(b.format)) { x.format = trim(b.format); }
      bindings.push(x);
    }
    for (var k = 0; k < names.length; k++) { if (!seen[names[k]]) { bindings.push({ name: names[k], path: names[k], sample: '', description: '' }); warnings.push('placeholder ' + names[k] + ' had no mapping: it reads ' + names[k] + ' from the event'); } }
    var unused = [];
    for (var u = 0; u < bindings.length; u++) { var hit = false; for (var v = 0; v < names.length; v++) { if (names[v] === bindings[u].name) { hit = true; } } if (!hit) { unused.push(bindings[u].name); } }
    if (unused.length) { warnings.push('mapped but not on the label: ' + unused.join(', ')); }
    var tr = isObj(d.trigger) ? d.trigger : null, trigger = null;
    if (tr && trim(tr.device)) {
      trigger = { device: trim(tr.device), mode: tr.mode === 'everyN' || tr.mode === 'always' ? tr.mode : 'change', enabled: tr.enabled !== false };
      if (trim(tr.subscription)) { trigger.subscription = trim(tr.subscription); }
      if (trim(tr.topicFilter)) { trigger.topicFilter = trim(tr.topicFilter); }
      if (trim(tr.keyPath)) { trigger.keyPath = trim(tr.keyPath); }
      if (trim(tr.countPath)) { trigger.countPath = trim(tr.countPath); }
      if (trigger.mode === 'everyN') { var n = num(tr.everyN); if (!(n >= 1)) { errors.push('every N must be 1 or more'); } trigger.everyN = Math.floor(n || 1); }
      if (tr.stopAfter !== undefined && tr.stopAfter !== null && tr.stopAfter !== '' && !(num(tr.stopAfter) >= 0)) { errors.push('stop after must be 0 (never) or more'); }
      if (isArr(tr.decode) && tr.decode.length) { trigger.decode = tr.decode; }
      if (isObj(tr.read) && trim(tr.read.functionId)) { trigger.read = tr.read; }
      if (isObj(tr.ack) && trim(tr.ack.functionId)) { trigger.ack = tr.ack; }
      trigger.stopAfter = stopLimit({ stopAfter: tr.stopAfter, ack: trigger.ack });
      if (!trigger.subscription && !trigger.topicFilter) { warnings.push('the trigger names no subscription or topic: every message of ' + trigger.device + ' is a candidate'); }
    }
    /* the native mapping: a Fuuz Data Mapping run by a System flow (event -> { values }); without one, each placeholder
       reads its path (JSONata over the event) */
    var mp = isObj(d.mapping) ? d.mapping : null, mapping = null;
    if (mp && trim(mp.flowId)) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(trim(mp.flowId))) { errors.push('the mapping flow id must be letters, digits and _'); }
      mapping = { flowId: trim(mp.flowId), dataMappingId: trim(mp.dataMappingId) || null };
    }
    var dpmm = DPMM[dpi];
    var design = {
      engine: ENGINE, formatVersion: 1,
      stock: { widthDots: Math.round(wIn * dpi), heightDots: Math.round(hIn * dpi), dpmm: dpmm, dpi: dpi, displayUnit: 'in' },
      template: tpl, bindings: bindings, mapping: mapping,
      samplePayload: isObj(d.samplePayload) ? d.samplePayload : {},
      site: trim(d.site), productFamily: trim(d.productFamily),
      trigger: trigger, printerDeviceId: trim(d.printerDeviceId) || null,
      copies: Math.max(1, Math.min(99, Math.floor(num(d.copies) || 1)))
    };
    return { ok: errors.length === 0, errors: errors, warnings: warnings, design: design, name: name, description: str(d.description), notes: str(d.notes) || 'Saved from the Label Designs screen' };
  }

  /* the DocumentDesign custom fields of a stored design (see build.mjs CUSTOM_FIELDS) */
  function customFields(design) {
    var s = design.stock || {}, dpi = s.dpi || 203, tr = design.trigger || {};
    return {
      documentType: 'Zpl', documentEngine: ENGINE,
      pageWidth: Math.round(s.widthDots / dpi * 1000) / 1000, pageHeight: Math.round(s.heightDots / dpi * 1000) / 1000,
      pageSizeUnit: 'in', printDpi: dpi, pageOrientation: s.widthDots > s.heightDots ? 'landscape' : 'portrait',
      labelSite: design.site || '', labelProductFamily: design.productFamily || '',
      labelSourceDevice: tr.device || '', labelSourceKey: tr.topicFilter || tr.subscription || '',
      labelTrigger: tr.device ? (tr.mode || 'change') : '', labelPrinterDeviceId: design.printerDeviceId || ''
    };
  }

  /* the binding values a design shows with its sample data (the screen's instant preview) */
  function sampleValues(design) {
    var out = {}, bs = (design && design.bindings) || [];
    for (var i = 0; i < bs.length; i++) { out[bs[i].name] = bs[i].sample; }
    return out;
  }
  function formatsOf(design) {
    var out = {}, bs = (design && design.bindings) || [];
    for (var i = 0; i < bs.length; i++) { if (bs[i].format) { out[bs[i].name] = bs[i].format; } }
    return out;
  }

  /* id of a new design: the Label Designer's prefix, so both screens list it */
  function slugId(name, millis) {
    var s = str(name).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'label';
    return 'zplLabel_' + s + (millis ? '_' + (millis % 100000) : '');
  }

  return {
    ENGINE: ENGINE, DPMM: DPMM,
    placeholders: placeholders, merge: merge, formatValue: formatValue, gs1Check: gs1Check, escapeField: escapeField,
    normalizeSignal: normalizeSignal, decodeWords: decodeWords, mqttMatch: mqttMatch, getPath: getPath,
    matchTrigger: matchTrigger, keyOf: keyOf, readFields: readFields, planJobs: planJobs, stopLimit: stopLimit, autoCount: autoCount, furthestAuto: furthestAuto, normalizeDesign: normalizeDesign, customFields: customFields,
    sampleValues: sampleValues, formatsOf: formatsOf, slugId: slugId
  };
})();
