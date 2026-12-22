/* Plant Sim Label Designs: ZPL label designs per factory and product on the platform's DocumentDesign (engine
 * zpl-handlebars), their mapping to a simulator's production signal, a live offline preview and the printed-label history.
 * It runs in the canvas screen's iframe (sims/fuuz/lib/canvas-page.mjs). Data: the labelsDesignApi flow only, through
 * FZ.call. Merge and checks: LABEL_CORE (lib/core.js, the same code the flows run); preview: ZPL.renderZpl (lib/render.mjs). */
(function () {
  'use strict';
  var C = LABEL_CORE;
  var DPIS = [152, 203, 300, 600];
  var DEVICES = ['simsDistilleryModbus', 'simsCheeseLogix', 'simsFoodPlantOpcua', 'simsAutoPlantMqtt', 'simsMqttFactory'];
  var BLANK_ZPL = '^XA\n^CI28\n^FO40,40^A0N,50,40^FD{{productName}}^FS\n^FO40,110^A0N,30,26^FDLOT {{lot}}^FS\n^FO40,160^BY3^BCN,120,Y,N,N^FD{{lot}}^FS\n^XZ\n';
  var TABS = ['Design', 'ZPL', 'Mapping', 'Sample data', 'History'];
  var root = document.getElementById('root');
  var P = window.parent;

  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function msg(e) { return (e && e.message) || String(e); }
  function api(action, extra) {
    return FZ.call(Object.assign({ action: action }, extra || {}), 120000).then(function (r) {
      if (!r) { throw new Error('labelsDesignApi ' + action + ' returned nothing'); }
      return r;
    });
  }
  function confirmDiscard() { return !S.dirty || P.confirm('Discard the unsaved changes?'); }
  function pretty(x) { return JSON.stringify(x == null ? {} : x, null, 2); }

  var emptyTrigger = function () { return { device: '', mode: 'change', enabled: true, subscription: '', topicFilter: '', keyPath: 'value' }; };
  function blankForm() {
    return { id: null, name: '', description: '', notes: '', site: '', productFamily: '', widthIn: 4, heightIn: 2, dpi: 203,
      template: BLANK_ZPL, bindings: [], mapping: { flowId: '', dataMappingId: '' }, trigger: emptyTrigger(), printerDeviceId: '', copies: 1, active: true, sampleText: '{}' };
  }
  function formOf(id, name, description, active, d, notes) {
    var s = d.stock;
    return { id: id, name: name, description: description || '', notes: notes || '', site: d.site || '', productFamily: d.productFamily || '',
      widthIn: Math.round((s.widthDots / s.dpi) * 1000) / 1000, heightIn: Math.round((s.heightDots / s.dpi) * 1000) / 1000, dpi: s.dpi,
      template: d.template, bindings: (d.bindings || []).map(function (b) { return Object.assign({}, b); }),
      mapping: { flowId: (d.mapping && d.mapping.flowId) || '', dataMappingId: (d.mapping && d.mapping.dataMappingId) || '' }, trigger: Object.assign(emptyTrigger(), d.trigger || {}),
      printerDeviceId: d.printerDeviceId || '', copies: d.copies || 1, active: active, sampleText: pretty(d.samplePayload) };
  }
  /* the save input lib/core.js normalizeDesign takes (the same the seeds use) */
  function inputOf(f) {
    var samplePayload = {};
    try { samplePayload = JSON.parse(f.sampleText || '{}'); } catch (e) { /* checked separately */ }
    var t = f.trigger;
    var trigger = t.device ? Object.assign({}, t, { subscription: t.subscription || undefined, topicFilter: t.topicFilter || undefined,
      everyN: t.mode === 'everyN' ? Number(t.everyN || 1) : undefined }) : null;
    return { name: f.name, description: f.description, notes: f.notes, site: f.site, productFamily: f.productFamily,
      widthIn: Number(f.widthIn), heightIn: Number(f.heightIn), dpi: Number(f.dpi), template: f.template, bindings: f.bindings,
      mapping: f.mapping && f.mapping.flowId ? { flowId: f.mapping.flowId, dataMappingId: f.mapping.dataMappingId || null } : null,
      trigger: trigger, printerDeviceId: f.printerDeviceId || null, copies: Number(f.copies) || 1, samplePayload: samplePayload, active: f.active };
  }

  var S = { rows: [], search: '', form: null, dirty: false, versions: [], renders: [], printers: [], subs: [], tab: 0, busy: false,
    toast: null, previewMode: 'sample', eventZpl: null };

  /* ---------- derived ---------- */
  function derived() {
    var f = S.form; if (!f) { return null; }
    var norm = C.normalizeDesign(inputOf(f));
    var sampleOk = true; try { JSON.parse(f.sampleText || '{}'); } catch (e) { sampleOk = false; }
    var placeholders = C.placeholders(f.template);
    var sampleMerge = norm && norm.design ? C.merge(norm.design.template, C.sampleValues(norm.design), C.formatsOf(norm.design)) : null;
    var shownZpl = S.previewMode === 'event' && S.eventZpl ? S.eventZpl.zpl : (sampleMerge && sampleMerge.zpl) || '';
    return { norm: norm, sampleOk: sampleOk, placeholders: placeholders, sampleMerge: sampleMerge, shownZpl: shownZpl };
  }
  function shown(D, name, v) {
    var b = D && D.norm.design ? D.norm.design.bindings.filter(function (x) { return x.name === name; })[0] : null;
    return v === null || v === undefined ? '(none)' : b && b.format ? String(C.formatValue(v, b.format)) : String(v);
  }

  /* ---------- rendering ---------- */
  function toast(sev, text) { S.toast = { sev: sev, msg: text }; renderToast(); }
  function renderToast() {
    var el = document.getElementById('toast'); if (!el) { return; }
    el.innerHTML = S.toast ? '<div class="alert ' + S.toast.sev + '"><span class="grow">' + esc(S.toast.msg) + '</span><button class="btn text small" data-act="toastClose">Close</button></div>' : '';
    FZ.fit();
  }

  function renderList() {
    var rows = S.rows.map(function (r) {
      var sub = [r.site, r.productFamily, r.stock ? (r.stock.widthDots / r.stock.dpi).toFixed(1) + ' x ' + (r.stock.heightDots / r.stock.dpi).toFixed(1) + ' in ' + r.stock.dpi + ' dpi' : '', r.source ? 'on ' + r.source : ''].filter(Boolean).join(' | ');
      return '<li class="' + (S.form && S.form.id === r.id ? 'sel' : '') + '" data-act="open" data-id="' + esc(r.id) + '"><div class="grow"><div class="' + (r.active ? '' : 'faded') + '">' + esc(r.name)
        + (r.active ? '' : ' ' + window.FzKit.pill('Inactive', { tone: 'offline', size: 'sm' })) + '</div><div class="tiny muted">' + esc(sub) + '</div></div>'
        + '<label class="switch" title="' + (r.active ? 'Deactivate (signals stop printing it)' : 'Activate') + '"><input type="checkbox" data-act="toggle" data-id="' + esc(r.id) + '"' + (r.active ? ' checked' : '') + '><span></span></label></li>';
    }).join('');
    return '<div class="card list"><div class="row pad8"><input class="in grow" id="search" placeholder="Search designs" value="' + esc(S.search) + '"><button class="btn small" data-act="add">Add</button></div>'
      + '<ul class="rows">' + rows + '</ul>'
      + (S.rows.length ? '' : '<div class="pad8"><p class="small muted">No label designs yet.</p></div>')
      + '<div class="pad8 top-line"><button class="btn outline small" data-act="seed"' + (S.busy ? ' disabled' : '') + '>Load sample formats</button></div></div>';
  }

  function field(label, key, value, opts) {
    opts = opts || {};
    var attrs = (opts.type ? ' type="' + opts.type + '"' : '') + (opts.step ? ' step="' + opts.step + '"' : '') + (opts.min ? ' min="' + opts.min + '"' : '') + (opts.mono ? ' class="in mono"' : ' class="in"');
    var input = opts.multiline ? '<textarea' + attrs + ' rows="' + (opts.rows || 2) + '" data-f="' + key + '" spellcheck="false">' + esc(value) + '</textarea>'
      : '<input' + attrs + ' data-f="' + key + '" value="' + esc(value) + '">';
    return '<label class="fld' + (opts.cls ? ' ' + opts.cls : '') + '"><span>' + esc(label) + '</span>' + input + (opts.help ? '<em>' + esc(opts.help) + '</em>' : '') + '</label>';
  }
  function select(label, key, value, options, opts) {
    opts = opts || {};
    return '<label class="fld' + (opts.cls ? ' ' + opts.cls : '') + '"><span>' + esc(label) + '</span><select class="in" data-f="' + key + '">'
      + options.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(value) ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('')
      + '</select>' + (opts.help ? '<em>' + esc(opts.help) + '</em>' : '') + '</label>';
  }

  function renderTab(D) {
    var f = S.form, t = f.trigger;
    if (S.tab === 0) {
      var vers = S.versions.length ? '<div><div class="sub">Versions</div>' + S.versions.map(function (v) {
        return '<div class="small' + (v.live ? '' : ' muted') + '">' + esc(v.number) + ' ' + (v.live ? '(live)' : v.deployed ? '' : '(draft)') + ' - ' + esc((v.createdAt || '').slice(0, 16).replace('T', ' ')) + ' - ' + esc(v.description) + '</div>';
      }).join('') + '</div>' : '';
      return '<div class="stack narrow">' + field('Name *', 'name', f.name) + field('Description', 'description', f.description, { multiline: true })
        + '<div class="row2">' + field('Site', 'site', f.site) + field('Product family', 'productFamily', f.productFamily) + '</div>'
        + '<div class="row2">' + field('Width (in)', 'widthIn', f.widthIn, { type: 'number', step: '0.25', min: '0.25' }) + field('Height (in)', 'heightIn', f.heightIn, { type: 'number', step: '0.25', min: '0.25' })
        + select('Print density', 'dpi', f.dpi, DPIS.map(function (d) { return [d, d + ' dpi']; })) + field('Copies', 'copies', f.copies, { type: 'number', min: '1' }) + '</div>'
        + field('Version notes (what changed)', 'notes', f.notes)
        + '<label class="row"><input type="checkbox" data-f="active"' + (f.active ? ' checked' : '') + '> Active (production signals print it)</label>' + vers + '</div>';
    }
    if (S.tab === 1) {
      return '<div class="stack"><div class="row wr" id="chips">' + chips(D) + '</div>'
        + '<textarea class="in mono big" rows="22" data-f="template" spellcheck="false">' + esc(f.template) + '</textarea>'
        + '<div class="tiny muted">ZPL with {{placeholder}} values. Values are escaped (^FH) so ^, ~ and _ in data cannot break the label. Formats on the Mapping tab: upper, digits:N, max:N, fixed:N, int, gs1 (adds the GS1 check digit).</div></div>';
    }
    if (S.tab === 2) {
      var devs = DEVICES.concat(S.subs.map(function (s) { return s.device; })).filter(function (d, i, a) { return d && a.indexOf(d) === i; });
      var subsOf = S.subs.filter(function (s) { return !t.device || s.device === t.device; });
      var printers = [['', '(none: record only, do not print)']].concat(S.printers.map(function (p) { return [p.id, p.name + ' (' + p.driver + ')']; }));
      if (f.printerDeviceId && !S.printers.some(function (p) { return p.id === f.printerDeviceId; })) { printers.push([f.printerDeviceId, f.printerDeviceId]); }
      var out = '<div class="stack"><div class="sub">Production signal (what prints the label)</div><div class="row2">'
        + select('Source device', 't.device', t.device, [['', '(none: manual printing only)']].concat(devs.map(function (d) { return [d, d]; })))
        + (subsOf.length ? select('Subscription key', 't.subscription', t.subscription || '', [['', '(any)']].concat(subsOf.map(function (s) { return [s.key, s.key + ' - ' + s.name]; })), { help: 'the last part of the subscription id, e.g. POST' })
          : field('Subscription key', 't.subscription', t.subscription || '', { help: 'the last part of the subscription id, e.g. POST' }))
        + field('MQTT topic filter', 't.topicFilter', t.topicFilter || '', { help: '+ and # wildcards', cls: 'wide' }) + '</div><div class="row2">'
        + select('Print when', 't.mode', t.mode, [['change', 'the key changes (one label per posting)'], ['everyN', 'every N counts'], ['always', 'every message']]);
      if (t.mode === 'change') { out += field('Key path', 't.keyPath', t.keyPath || '', { help: 'e.g. fields.seq or payload.posting,payload.seq' }); }
      if (t.mode === 'everyN') { out += field('Counter path', 't.countPath', t.countPath || '') + field('N', 't.everyN', t.everyN || 1, { type: 'number' }); }
      out += field('Stop after (labels)', 't.stopAfter', C.stopLimit(t), { type: 'number', help: '0 = never stop. Save to print that many again.' });
      out += select('Printer', 'printerDeviceId', f.printerDeviceId, printers, { help: S.printers.length ? 'Device of a printer driver' : 'No printer devices yet (README: labelsZebraLine1)' }) + '</div>';
      if (t.decode || t.read || t.ack) {
        out += '<div class="alert info">' + (t.decode ? 'Decodes ' + t.decode.length + ' fields from the Modbus words. ' : '') + (t.read ? 'Reads the posting with ' + esc(t.read.functionId) + '. ' : '')
          + (t.ack ? 'Acknowledges with ' + esc(t.ack.functionId) + ' after printing.' : '') + '</div>';
      }
      var m = f.mapping || {}, native = !!m.flowId;
      out += '<hr><div class="sub">Placeholder mapping: a Fuuz Data Mapping</div>'
        + '<div class="small muted">The event (value, payload, fields, topic, receivedAt ...) becomes the placeholder values in the Data Mapper, the mapping tool of the platform. '
        + 'A mapping flow runs it: Request, an optional Prepare transform for string work, a Data Mapping node, Response { values }. labelsPrint calls that flow for every label.</div>'
        + '<div class="row2">' + field('Mapping flow', 'm.flowId', m.flowId, { help: 'e.g. labelMapBourbonPallet' }) + field('Data Mapping', 'm.dataMappingId', m.dataMappingId, { help: 'e.g. labelMap_BourbonPallet' }) + '</div>'
        + (native ? '<div class="row wr">'
          + (m.dataMappingId ? '<button class="btn outline small" data-act="openUrl" data-url="' + esc('/system/orchestration/dataMappings/' + encodeURIComponent(m.dataMappingId)) + '">Open in the Data Mapper</button>' : '')
          + '<button class="btn outline small" data-act="openUrl" data-url="' + esc('/system/orchestration/dataFlows/' + encodeURIComponent(m.flowId)) + '">Open the mapping flow</button>'
          + '<span class="tiny muted">Change the mapping there, deploy it, then Test with sample here.</span></div>'
          : '<div class="alert info">No Data Mapping yet: each placeholder reads the path below (JSONata over the event). Course 1 builds the Data Mapping and its flow; then enter the flow here and Save.</div>');
      out += '<div class="row"><div class="sub grow">Placeholders' + (native ? ' (format and sample; the values come from the Data Mapping)' : '') + '</div><button class="btn text small" data-act="sync">Add missing placeholders</button></div>';
      out += f.bindings.map(function (b, i) {
        var bad = D.placeholders.indexOf(b.name) < 0;
        return '<div class="row bind"><input class="in w150' + (bad ? ' err' : '') + '" placeholder="Placeholder" data-b="' + i + ':name" value="' + esc(b.name) + '">'
          + (native ? '<span class="tiny muted grow2">' + esc(b.description || '') + '</span>' : '<input class="in mono grow2" placeholder="Path / expression" data-b="' + i + ':path" value="' + esc(b.path) + '">')
          + '<input class="in w100" placeholder="Format" data-b="' + i + ':format" value="' + esc(b.format || '') + '">'
          + '<input class="in grow" placeholder="Sample" data-b="' + i + ':sample" value="' + esc(b.sample) + '">'
          + '<button class="btn text small" title="Remove mapping" data-act="unbind" data-i="' + i + '">x</button></div>';
      }).join('');
      return out + '</div>';
    }
    if (S.tab === 3) {
      return '<div class="stack"><div class="small muted">A raw message as the gateway delivers it ({ "message": { "topic": &lt;routing key&gt;, "value": ... } }), optionally with a device read answer, or an already shaped event. Test with sample runs the mapping on the server.</div>'
        + '<textarea class="in mono big' + (D.sampleOk ? '' : ' err') + '" rows="18" data-f="sampleText" spellcheck="false">' + esc(f.sampleText) + '</textarea><div class="tiny err-text" id="sampleErr">' + (D.sampleOk ? '' : 'Not valid JSON') + '</div></div>';
    }
    var limit = C.stopLimit(t), autos = S.renders.filter(function (r) { return r.auto; });
    var made = autos.length ? C.autoCount(C.furthestAuto(autos.map(function (r) { return r.auto; }), S.liveVersionId), S.liveVersionId) : 0;
    var stopped = t.device && limit > 0 && made >= limit;
    return '<div class="stack">' + (stopped ? '<div class="alert info">Stopped after ' + made + ' labels from the production signal. Save the design to print ' + limit + ' more.</div>' : '') + (S.renders.length ? '' : '<div class="small muted">No labels printed from this design yet.</div>') + S.renders.map(function (r, i) {
      var K = window.FzKit, chip = r.printed ? K.pill('Printed on ' + r.printerDeviceId, { tone: 'ok', dot: true }) : r.printError ? K.pill('Print failed', { tone: 'error', dot: true, title: r.printError }) : K.pill('Not printed', { tone: 'neutral' });
      return '<div class="card"><div class="row"><span class="small grow">' + esc((r.createdAt || '').slice(0, 19).replace('T', ' ')) + ' - v' + esc(r.version) + ' - ' + esc(r.source) + '</span>' + chip
        + '<button class="btn text small" data-act="showRender" data-i="' + i + '">Show</button></div>'
        + (r.printError ? '<div class="tiny err-text">' + esc(r.printError) + '</div>' : '')
        + (r.values ? '<div class="tiny muted brk">' + esc(Object.keys(r.values).map(function (k) { return k + '=' + shown(D, k, r.values[k]); }).join('  ')) + '</div>' : '') + '</div>';
    }).join('') + '</div>';
  }

  function chips(D) {
    var f = S.form;
    return '<span class="tiny">Placeholders:</span>' + (D.placeholders.length ? D.placeholders.map(function (p) {
      var bound = f.bindings.some(function (b) { return b.name === p; });
      return window.FzKit.pill('{{' + p + '}}', { tone: bound ? 'info' : 'warning', variant: 'outline', title: bound ? 'Bound' : 'Not bound to a field' });
    }).join('') : '<span class="tiny muted">none - write {{name}} inside a ^FD field</span>');
  }

  function renderHead(D) {
    var f = S.form, n = D.norm;
    return '<div class="row pad8"><b class="grow ell">' + esc(f.name || 'New label design') + (S.dirty ? ' *' : '') + '</b><span class="tiny muted">' + esc(f.id || 'not saved') + '</span>'
      + '<button class="btn text small" data-act="clone">Clone</button><button class="btn small" data-act="save"' + (S.busy || !n.ok ? ' disabled' : '') + '>Save</button></div>'
      + (!n.ok ? '<div class="alert error mx">' + esc(n.errors.join('; ')) + '</div>' : n.warnings && n.warnings.length ? '<div class="alert info mx">' + esc(n.warnings.join('; ')) + '</div>' : '');
  }

  function renderPreview(D) {
    var n = D.norm, out = '<div class="row"><b class="grow">Preview</b><div class="seg"><button class="' + (S.previewMode === 'sample' ? 'on' : '') + '" data-act="mode" data-m="sample">Sample values</button>'
      + '<button class="' + (S.previewMode === 'event' ? 'on' : '') + '" data-act="mode" data-m="event"' + (S.eventZpl ? '' : ' disabled') + '>Event</button></div></div>'
      + '<div class="row wr"><button class="btn outline small" data-act="test" data-w="sample"' + (S.busy || !n.ok ? ' disabled' : '') + '>Test with sample</button>'
      + '<button class="btn outline small" data-act="test" data-w="last"' + (S.busy || !n.ok || !S.renders.some(function (r) { return r.event; }) ? ' disabled' : '') + '>Test with last event</button>'
      + '<button class="btn small sec" data-act="print"' + (S.busy || !S.form.id ? ' disabled' : '') + '>Print now</button></div>';
    if (S.previewMode === 'event' && S.eventZpl) { out += '<div class="tiny muted">' + esc(S.eventZpl.note) + '</div>'; }
    if (n.design) {
      var stock = n.design.stock, r;
      try { r = ZPL.renderZpl(D.shownZpl, stock); } catch (e) { r = { error: msg(e) }; }
      if (r.error) { out += '<div class="alert error">The preview failed: ' + esc(r.error) + '</div>'; }
      else {
        out += '<div class="label" aria-label="Label preview">' + r.svg + '</div><div class="tiny muted">' + (stock.widthDots / stock.dpi).toFixed(2) + ' x ' + (stock.heightDots / stock.dpi).toFixed(2) + ' in, '
          + stock.dpi + ' dpi (' + stock.widthDots + ' x ' + stock.heightDots + ' dots). Preview drawn in the browser; fonts are approximate, barcodes are exact.</div>'
          + (r.diagnostics || []).slice(0, 6).map(function (d) { return '<div class="alert warning">' + esc(d.message) + '</div>'; }).join('');
      }
    }
    if (S.previewMode === 'sample' && D.sampleMerge && D.sampleMerge.missing && D.sampleMerge.missing.length) { out += '<div class="alert warning">No sample value for ' + esc(D.sampleMerge.missing.join(', ')) + '.</div>'; }
    if (S.previewMode === 'event' && S.eventZpl && S.eventZpl.values) {
      out += '<div><div class="sub">Values from the event</div>' + Object.keys(S.eventZpl.values).map(function (k) { return '<div class="tiny">' + esc(k) + ': ' + esc(shown(D, k, S.eventZpl.values[k])) + '</div>'; }).join('') + '</div>';
    }
    return out + '<label class="fld"><span>Merged ZPL (what the printer gets)</span><textarea class="in mono" rows="10" readonly>' + esc(D.shownZpl) + '</textarea></label>';
  }

  function render() {
    var D = derived(), html = '<div id="toast"></div><div class="layout">' + renderList();
    if (!S.form) {
      html += '<div class="card pad16 span2"><h2>Label designs</h2><p class="small muted">Pick a design on the left, Add a new one, or Load the sample formats (one per simulated factory).</p></div>';
    } else {
      html += '<div class="card editor"><div id="head">' + renderHead(D) + '</div><div class="tabs">' + TABS.map(function (t, i) {
        return '<button class="' + (S.tab === i ? 'on' : '') + '" data-act="tab" data-i="' + i + '">' + (i === 4 ? 'History (' + S.renders.length + ')' : t) + '</button>';
      }).join('') + '</div><div class="body" id="tab">' + renderTab(D) + '</div></div><div class="card preview" id="preview">' + renderPreview(D) + '</div>';
    }
    root.innerHTML = html + '</div>';
    renderToast();
    FZ.fit();
  }
  /* after typing: refresh what depends on the form, without re-rendering the inputs being typed in */
  var pending = null;
  function refreshDerived() {
    if (pending) { clearTimeout(pending); }
    pending = setTimeout(function () {
      pending = null;
      var D = derived(); if (!D) { return; }
      var h = document.getElementById('head'), p = document.getElementById('preview'), c = document.getElementById('chips'), se = document.getElementById('sampleErr');
      if (h) { h.innerHTML = renderHead(D); }
      if (p) { p.innerHTML = renderPreview(D); }
      if (c) { c.innerHTML = chips(D); }
      if (se) { se.textContent = D.sampleOk ? '' : 'Not valid JSON'; }
      FZ.fit();
    }, 150);
  }

  /* ---------- actions ---------- */
  function refresh(q) {
    return api('list', { search: q == null ? S.search : q }).then(function (r) { if (!r.ok) { throw new Error(r.error || 'list failed'); } S.rows = r.rows || []; render(); }).catch(function (e) { toast('error', msg(e)); });
  }
  function open(id, force) {
    if (!force && !confirmDiscard()) { return Promise.resolve(); }
    S.busy = true;
    return api('get', { id: id }).then(function (r) {
      if (!r.ok) { throw new Error(r.error); }
      var live = (r.versions || []).filter(function (v) { return v.live; })[0] || (r.versions || [])[0];
      S.form = formOf(r.id, r.name, r.description, r.active, r.design, live ? live.description : '');
      S.versions = r.versions || []; S.renders = r.renders || []; S.liveVersionId = r.deployedVersionId || null; S.dirty = false; S.eventZpl = null; S.previewMode = 'sample';
    }).catch(function (e) { toast('error', msg(e)); }).then(function () { S.busy = false; render(); });
  }
  function busy(p) { S.busy = true; render(); return p.catch(function (e) { toast('error', msg(e)); }).then(function () { S.busy = false; render(); }); }

  function save() {
    var D = derived(); if (!D) { return; }
    if (!D.norm.ok) { toast('error', D.norm.errors.join('; ')); return; }
    if (!D.sampleOk) { toast('error', 'The sample data is not valid JSON.'); return; }
    busy(api('save', { id: S.form.id, design: inputOf(S.form) }).then(function (r) {
      if (!r.ok) { throw new Error((r.errors || ['not saved']).join('; ')); }
      var w = r.warnings && r.warnings.length;
      S.dirty = false;
      return refresh().then(function () { return open(r.id, true); }).then(function () { toast(w ? 'warning' : 'success', 'Saved ' + r.id + ' version ' + r.number + (w ? ' - ' + r.warnings.join('; ') : '')); });
    }));
  }
  function toggleActive(id) {
    var row = S.rows.filter(function (r) { return r.id === id; })[0]; if (!row) { return; }
    api('setActive', { id: id, active: !row.active }).then(function (r) {
      toast('success', row.name + ' is now ' + (r.active ? 'active' : 'inactive') + (r.active ? '' : ': production signals no longer print it') + '.');
      if (S.form && S.form.id === id) { S.form.active = !!r.active; }
      return refresh();
    }).catch(function (e) { toast('error', msg(e)); render(); });
  }
  function seed() {
    busy(api('seed', {}).then(function (r) {
      var w = r.warnings && r.warnings.length;
      toast(w ? 'warning' : 'success', 'Sample formats: ' + (r.created || []).length + ' created, ' + (r.existing || []).length + ' already there.' + (w ? ' ' + r.warnings.join(' ') : ''));
      return refresh();
    }));
  }
  /* server preview: the design's mapping (its Data Mapping flow) over a real event (the sample message, or the last label's event) */
  function testWith(which) {
    var D = derived(), f = S.form, source;
    if (which === 'last') {
      var last = S.renders.filter(function (r) { return r.event; })[0];
      if (!last) { toast('info', 'No printed label yet: the history is empty. Test with the sample instead.'); return; }
      source = { event: last.event };
    } else {
      if (!D.sampleOk) { toast('error', 'The sample data is not valid JSON.'); return; }
      var s = JSON.parse(f.sampleText || '{}');
      source = s.message !== undefined ? { message: s.message, read: s.read, device: f.trigger.device || undefined } : { event: s.event || s };
    }
    busy(api('preview', Object.assign({ designId: f.id || '__unsaved__', design: D.norm.design }, source)).then(function (r) {
      if (!r.zpl) { throw new Error(r.error || 'No ZPL came back.'); }
      S.eventZpl = { zpl: r.zpl, values: r.values, missing: r.missing, note: which === 'last' ? 'Last event (' + ((S.renders[0] || {}).createdAt || '') + ')' : 'Sample message' };
      S.previewMode = 'event';
      if (r.missing && r.missing.length) { toast('warning', 'No value for ' + r.missing.join(', ') + '.'); }
    }));
  }
  function print() {
    var f = S.form, D = derived(); if (!f || !f.id) { return; }
    if (S.dirty) { toast('warning', 'Save first: Print now prints the deployed design.'); return; }
    var printer = f.printerDeviceId || P.prompt('Printer device id (Device of the TCP Printer driver)', (S.printers[0] || {}).id || '') || '';
    if (!printer) { return; }
    var last = S.renders.filter(function (r) { return r.event; })[0];
    var s = D.sampleOk ? JSON.parse(f.sampleText || '{}') : {};
    var src = S.previewMode === 'event' && last ? { event: last.event } : s.message !== undefined ? { message: s.message, read: s.read } : { values: C.sampleValues(D.norm.design) };
    busy(api('print', Object.assign({ designId: f.id, printerDeviceId: printer, allowMissing: true }, src)).then(function (r) {
      toast(r.ok ? 'success' : 'error', r.ok ? 'Sent to ' + printer + (r.renderId ? ', recorded ' + r.renderId : '') + '.' : (r.stage || 'print') + ': ' + (r.error || r.printError));
      return open(f.id, true);
    }));
  }

  /* ---------- events ---------- */
  root.addEventListener('click', function (ev) {
    var t = ev.target.closest('[data-act]'); if (!t || t.disabled) { return; }
    var act = t.getAttribute('data-act'), f = S.form;
    if (act === 'toggle') { ev.stopPropagation(); ev.preventDefault(); toggleActive(t.getAttribute('data-id')); return; }
    if (ev.target.closest('.switch')) { return; }
    if (act === 'open') { open(t.getAttribute('data-id')); }
    else if (act === 'add') { if (confirmDiscard()) { S.form = blankForm(); S.versions = []; S.renders = []; S.dirty = true; S.eventZpl = null; S.tab = 0; render(); } }
    else if (act === 'seed') { seed(); }
    else if (act === 'tab') { S.tab = Number(t.getAttribute('data-i')); render(); }
    else if (act === 'save') { save(); }
    else if (act === 'clone') {
      S.form = Object.assign({}, f, { id: null, name: f.name + ' (copy)', notes: 'Cloned from ' + (f.id || f.name) });
      S.versions = []; S.renders = []; S.dirty = true; S.eventZpl = null; render(); toast('info', 'Copy made: change it and Save to create the new design.');
    }
    else if (act === 'sync') {
      var have = f.bindings.map(function (b) { return b.name; });
      var add = C.placeholders(f.template).filter(function (p) { return have.indexOf(p) < 0; }).map(function (p) { return { name: p, path: 'fields.' + p, sample: '', description: '' }; });
      if (add.length) { f.bindings = f.bindings.concat(add); S.dirty = true; render(); } else { toast('info', 'Every placeholder already has a mapping.'); }
    }
    else if (act === 'unbind') { f.bindings.splice(Number(t.getAttribute('data-i')), 1); S.dirty = true; render(); }
    else if (act === 'mode') { S.previewMode = t.getAttribute('data-m'); refreshDerived(); }
    else if (act === 'test') { testWith(t.getAttribute('data-w')); }
    else if (act === 'print') { print(); }
    else if (act === 'showRender') {
      var r = S.renders[Number(t.getAttribute('data-i'))];
      if (r && r.zpl) { S.eventZpl = { zpl: r.zpl, values: r.values, note: 'Label ' + r.name }; S.previewMode = 'event'; refreshDerived(); }
    }
    else if (act === 'openUrl') { window.FZ.open(t.getAttribute('data-url')); }
    else if (act === 'toastClose') { S.toast = null; renderToast(); }
  });
  function onEdit(ev) {
    var t = ev.target, k = t.getAttribute('data-f'), b = t.getAttribute('data-b'), f = S.form;
    if (t.id === 'search') { S.search = t.value; return; }
    if (!f || (!k && !b)) { return; }
    if (b) { var p = b.split(':'); f.bindings[Number(p[0])][p[1]] = t.value; }
    else if (k.indexOf('m.') === 0) { f.mapping = Object.assign({ flowId: '', dataMappingId: '' }, f.mapping); f.mapping[k.slice(2)] = t.value.trim(); }
    else if (k.indexOf('t.') === 0) { f.trigger[k.slice(2)] = t.type === 'number' && t.value !== '' ? Number(t.value) : t.value; }
    else if (t.type === 'checkbox') { f[k] = t.checked; }
    else { f[k] = t.type === 'number' || k === 'dpi' ? Number(t.value) : t.value; }
    S.dirty = true;
    /* a select changes which inputs the tab shows: draw the tab again; typing only refreshes what depends on it */
    if (t.tagName === 'SELECT' && ev.type === 'change') { render(); } else { refreshDerived(); }
  }
  root.addEventListener('input', onEdit);
  root.addEventListener('change', function (ev) { if (ev.target.tagName === 'SELECT' || ev.target.type === 'checkbox') { if (ev.target.getAttribute('data-act') !== 'toggle') { onEdit(ev); } } });
  root.addEventListener('keydown', function (ev) { if (ev.target.id === 'search' && ev.key === 'Enter') { refresh(S.search); } });

  render();
  refresh('');
  api('lookups', {}).then(function (r) { S.printers = r.printers || []; S.subs = r.subscriptions || []; if (S.form && S.tab === 2) { render(); } }).catch(function () { /* lookups are optional */ });
})();
