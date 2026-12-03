/*
 * canvas-page.mjs: an HTML page in a standard canvas screen, with one API flow behind it. For tenants that don't run
 * React sandbox screens (build.mfgx answers "The component type sandbox is not supported."), the Bootcamp 301 screens
 * and Label Designs use this instead.
 *
 * The screen:
 *   - a Form whose transform returns { data: { markdown } }: an <iframe sandbox srcdoc> holding the page (built here, at
 *     build time) shown by a DisplayText with format markdown, the same pattern as the device dashboards
 *     (sims/fuuz/dashboards). The frame is same-origin, so the page can reach the screen's DOM.
 *   - a hidden bridge (a Container with the platform's own Hide): a Form with a Text input (the request), a Flow Button
 *     and a DisplayText (the reply).
 *   - an inline web flow (Screen type) behind the Flow Button: Request -> Set Context (parse the request) ->
 *     Execute Flow <api flow> -> Set Field Value (the reply field) -> Response.
 * The page (BRIDGE_JS, window.FZ.call(payload)) writes the request JSON into the input the way a person would type it
 * (native value setter and an input event), clicks the Flow Button, and reads the reply field until the reply with its
 * request id appears. Calls run one at a time. The Flow Button adds the signed-in user's id ($metadata.user.id) to every
 * payload as userId. The page makes no API calls of its own.
 * Every page carries the shared-ui kit's HTML port from ../dashboards (kit.css tokens and components, kit.js as
 * window.FzKit), so it looks like the device dashboards, and picks light or dark the same way they do.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
const node = (resolvedName, props, name, parent, nodes = [], isCanvas = true) => ({ type: { resolvedName }, isCanvas, props, displayName: resolvedName, custom: { elementName: name }, parent, hidden: false, nodes, linkedNodes: {} });
const box = (extra = {}) => ({ padding: 0, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto',
  hidden: false, flexGrow: false, shadow: false, borderRadius: 0, background: 'transparent', style: { minWidth: 0, maxWidth: '100%' }, ...extra });
const dyn = (transform, context, key) => ({ __transform: transform, __dynamicFields: { payload: null, context }, __cacheKey: key, __remote: false });
const formProps = (transform, remote) => ({ query: { api: 'Application', query: null, dataPath: 'edges[0]', dataTransform: { transform, remote },
  dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, dataChangeIndicatorSize: 'normal' },
  blockNavigationWhenDirty: false, enableConfirmOnDataChanged: false, flexGrow: false, flexShrink: false, height: 'auto' });
const display = (name, form, dataPath, format = null) => node('DisplayText', { type: 'display', format, label: '', labelPosition: { id: 'null', label: 'None' },
  dataPath, formElement: form, query: { fields: [] }, width: '100%', height: 'auto', validation: { required: false }, visible: true }, name, null, [], false);
const setField = (id, form, field, value, next = []) => ({ id, name: 'Set ' + field, type: 'setFieldValue', logging: LOG,
  data: { screenElementTransform: JSON.stringify(form), fieldTransform: JSON.stringify(field), valueTransform: value, nextNodes: next } });

export const escScript = s => s.replace(/<\/script>/gi, '<\\/script>');
/* light minify: drop block comments, comment-only lines and indentation (the page sources have no multi-line strings) */
export const slim = t => t.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//')).join('\n');

/* the bridge's names in the screen, per page (prefix keeps two pages' bridges apart) */
export function bridgeNames(prefix) {
  return { form: prefix + 'Bridge', req: prefix + 'Req', reply: prefix + 'Reply', button: prefix + ' call', flow: `inline_${prefix}Call` };
}

/* the page's side of the bridge: window.FZ = { call(payload, timeoutMs), parent, fit() } */
export function bridgeJs(prefix) {
  const B = bridgeNames(prefix);
  return `(function () {
  var B = ${JSON.stringify({ req: B.req, reply: B.reply, button: B.button })};
  var P = window.parent, D = null; try { D = P.document; } catch (e) { D = null; }
  function field(path) { return D ? D.querySelector('[data-data-path="' + path + '"]') : null; }
  function input() {
    if (!D) { return null; }
    var w = field(B.req), el = w && /^(INPUT|TEXTAREA)$/.test(w.tagName) ? w : (w && w.querySelector('input,textarea'));
    return el || D.querySelector('input[name="' + B.req + '"],textarea[name="' + B.req + '"]');
  }
  function button() {
    if (!D) { return null; }
    var all = D.querySelectorAll('button');
    for (var i = 0; i < all.length; i++) { if ((all[i].textContent || '').trim() === B.button) { return all[i]; } }
    return null;
  }
  function replyText() {
    var el = field(B.reply); if (!el) { return ''; }
    var ps = el.querySelectorAll('p'); return ((ps.length ? ps[ps.length - 1] : el).textContent || '').trim();
  }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function ready(deadline) {
    if (input() && button()) { return Promise.resolve(); }
    if (Date.now() > deadline) { return Promise.reject(new Error(D ? 'The screen bridge did not load (input ' + B.req + ', button "' + B.button + '").' : 'The screen is not reachable from the page.')); }
    return wait(200).then(function () { return ready(deadline); });
  }
  function type(el, v) {
    var proto = el.tagName === 'TEXTAREA' ? P.HTMLTextAreaElement.prototype : P.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new P.Event('input', { bubbles: true }));
    el.dispatchEvent(new P.Event('change', { bubbles: true }));
  }
  var seq = 0, chain = Promise.resolve();
  /* type the request and make sure it is still there: the bridge form can finish loading after the page starts and
     clear the input, and then the button would send an empty request */
  function settle(text, tries) {
    var el = input();
    if (el.value !== text) { type(el, text); }
    return wait(350).then(function () {
      if (input().value === text || tries <= 0) { return; }
      return settle(text, tries - 1);
    });
  }
  function once(payload, timeoutMs, retries) {
    var id = 'r' + Date.now().toString(36) + '-' + (++seq), text = JSON.stringify(Object.assign({}, payload, { __rid: id })), before = '';
    return ready(Date.now() + 20000).then(function () {
      return settle(text, 5);
    }).then(function () {
      before = replyText();
      var b = button(); if (b.disabled) { return wait(500).then(function () { button().click(); }); }
      b.click();
    }).then(function () {
      var until = Date.now() + (timeoutMs || 120000);
      function poll() {
        var t = replyText(), m = null;
        if (t && t.charAt(0) === '{') { try { m = JSON.parse(t); } catch (e) { m = null; } }
        /* an answer with no request id: the button sent an empty request (the input was cleared); send it again */
        if (m && !m.__rid && t !== before && (retries || 0) < 2) { return wait(300).then(function () { return once(payload, timeoutMs, (retries || 0) + 1); }); }
        if (m && m.__rid === id) {
          var r = m.res;
          for (var k = 0; k < 2; k++) { if (r && typeof r === 'object' && !Array.isArray(r) && r.data && typeof r.data === 'object' && Object.keys(r).length <= 2) { r = r.data; } }
          return r;
        }
        if (Date.now() > until) { throw new Error('No answer from the screen flow in ' + Math.round((timeoutMs || 120000) / 1000) + ' s (' + (payload.action || 'call') + ').'); }
        return wait(150).then(poll);
      }
      return poll();
    });
  }
  function call(payload, timeoutMs) {
    var p = chain.then(function () { return once(payload || {}, timeoutMs); });
    chain = p.catch(function () { return null; });
    return p;
  }
  /* the height from the frame's top to the bottom of the screen's scrolling area, so a short page still fills it */
  function room(fe) {
    var s = fe.parentElement, cs;
    while (s && s !== P.document.body) { cs = P.getComputedStyle(s); if (/(auto|scroll)/.test(cs.overflowY) && s.clientHeight > 0) { break; } s = s.parentElement; }
    var top = fe.getBoundingClientRect().top, view = s && s !== P.document.body ? s.getBoundingClientRect() : { top: 0, bottom: P.innerHeight };
    var offset = top - view.top + (s && s !== P.document.body ? s.scrollTop : 0);
    var h = (s && s !== P.document.body ? s.clientHeight : P.innerHeight) - offset;
    return h > 0 ? Math.floor(h) : 0;
  }
  /* size the hosting iframe to the page (the markdown host shrink-wraps it and strips its style) */
  function fit() {
    try {
      var fe = window.frameElement; if (!fe) { return; }
      if (!fe.__sized) {
        fe.__sized = true; fe.style.width = '100%'; fe.style.border = '0'; fe.style.display = 'block';
        var p = fe.parentElement;
        for (var i = 0; i < 4 && p; i++) { if (i < 2) { p.style.width = '100%'; p.style.flex = '1 1 auto'; } p.style.margin = '0'; p.style.padding = '0'; p = p.parentElement; }
      }
      /* the body's own height: the document's scrollHeight is never less than the frame, so it would never shrink */
      /* --fill: the visible height, for page layouts that stretch to it (min-height: var(--fill)) */
      var r = room(fe), fill = Math.max(r - 2, 400) + 'px';
      if (document.documentElement.style.getPropertyValue('--fill') !== fill) { document.documentElement.style.setProperty('--fill', fill); }
      var hgt = Math.max(Math.ceil(document.body.getBoundingClientRect().height) + 2, 400, r);
      if (Math.abs(fe.offsetHeight - hgt) > 4) { fe.style.height = hgt + 'px'; }
    } catch (e) { /* not same-origin */ }
  }
  setInterval(fit, 500);
  /* theme, as the device dashboards pick it: the app's ThemeMode setting, else dark when the screen behind is dark */
  var mode = '';
  try { mode = String(JSON.parse(P.localStorage.getItem('settings') || '{}').ThemeMode || '').toLowerCase(); } catch (e) { mode = ''; }
  if (mode !== 'light' && mode !== 'dark') {
    try { var bg = P.getComputedStyle(D.body).backgroundColor.match(/\\d+/g); mode = bg && (Number(bg[0]) + Number(bg[1]) + Number(bg[2])) / 3 < 100 ? 'dark' : 'light'; } catch (e) { mode = 'light'; }
  }
  document.documentElement.setAttribute('data-theme', mode);
  if (mode === 'dark') { document.documentElement.className += ' dark'; }
  /* a link that opens in a new tab of the app (from the screen's document: the frame's sandbox has no popups) */
  function open(url) {
    try { var a = D.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener'; D.body.appendChild(a); a.click(); a.remove(); }
    catch (e) { window.open(url, '_blank'); }
  }
  /* the Clipboard API is refused in the frame (permissions policy), so copy through a selected textarea */
  function copy(text) {
    var ta = document.createElement('textarea'), ok = false;
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.top = '0'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (ok) { return Promise.resolve(); }
    try { return navigator.clipboard.writeText(text); } catch (e) { return Promise.reject(e); }
  }
  function query() { try { return new URLSearchParams(window.top.location.search); } catch (e) { return new URLSearchParams(''); } }
  window.FZ = { call: call, fit: fit, open: open, copy: copy, query: query, origin: function () { try { return window.top.location.origin; } catch (e) { return ''; } } };
})();`;
}

/* the shared-ui kit's HTML port, as the device dashboards use it (tokens, cards, pills, tables; window.FzKit) */
const KIT = p => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboards', p), 'utf8');
export const kitCss = () => KIT('kit.css');
export const kitJs = () => KIT('kit.js');

/* the page document: <head> with the kit's css and the page's, then the config, the kit, the bridge and the page script */
export function pageHtml({ title, css, config, configVar, js, prefix }) {
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + '</title>'
    + '<style>' + (kitCss() + '\n' + css).split('\n').map(l => l.trim()).join('') + '</style></head><body><div id="root"></div>'
    + '<script>window.' + configVar + '=' + escScript(JSON.stringify(config)) + ';</script>'
    + '<script>' + escScript(slim(kitJs())) + '</script>'
    + '<script>' + escScript(slim(bridgeJs(prefix))) + '</script>'
    + '<script>' + escScript(slim(js)) + '</script></body></html>';
}

/* the iframe markdown, as a JSONata string literal for the page form's transform */
export function iframeMarkdown(html) {
  const esc = html.split('&').join('&amp;').split('"').join('&quot;');
  return '<iframe sandbox="allow-scripts allow-same-origin allow-forms allow-downloads" style="width:100%;height:900px;border:0;display:block;background:transparent" srcdoc="' + esc + '"></iframe>';
}

/*
 * The canvas screen design: { components: [ canvas tab ] }.
 *   prefix   element-name prefix (bc, lbl)
 *   title    the tab title
 *   html     the page document (pageHtml)
 *   apiFlow  the flow the bridge calls (a Screen or System flow that takes the page's payload)
 */
export function canvasPageDesign({ prefix, title, html, apiFlow }) {
  const B = bridgeNames(prefix), design = {}, put = (name, n) => { design[name] = n; return name; };
  const pageForm = prefix + 'PageForm';
  /* the bridge: request input, Flow Button, reply text, in a hidden container (still mounted) */
  const req = put(B.req, node('TextInput', { type: 'text', label: B.req, dataPath: B.req, formElement: B.form, target: { dataPath: null }, validation: { required: false },
    width: '100%', padding: 0, height: 'auto', visible: true, variant: 'outlined', multiline: false, inputMode: 'text', disabled: false, autoFocus: false, clearable: false,
    uniqueValidationEnabled: false, query: { fields: [] } }, B.req, null, [], false));
  const btn = put(prefix + 'CallButton', node('FlowButton', { margin: 0, buttonColor: 'primary', text: B.button, title: B.button, width: 'auto', height: '32px', disabled: false, hidden: false,
    useIconButton: false, dataFlowId: B.flow,
    payload: dyn(`{ "req": $components.${B.form}.data.${B.req}, "userId": $metadata.user.id }`, [`components.${B.form}.data.${B.req}`], `${prefix}CallPayload`) }, prefix + 'CallButton', null, [], false));
  const reply = put(B.reply, display(B.reply, B.form, B.reply));
  const inner = put(prefix + 'BridgeBox', node('Container', box(), prefix + 'BridgeBox', null, [req, btn, reply]));
  const bridgeForm = put(B.form, node('Form', formProps('{}', false), B.form, null, [inner]));
  const bridge = put(prefix + 'Hidden', node('Container', box({ hidden: true }), prefix + 'Hidden', null, [bridgeForm]));
  /* the page */
  const shown = put(prefix + 'PageText', node('DisplayText', { type: 'display', format: 'markdown', label: '', labelPosition: { id: 'null', label: 'None' }, dataPath: 'data.markdown',
    formElement: pageForm, query: { fields: [] }, width: '100%', height: 'auto', validation: { required: false }, visible: true }, prefix + 'PageText', null, [], false));
  const pageInner = put(prefix + 'PageBox', node('Container', box(), prefix + 'PageBox', null, [shown]));
  const form = put(pageForm, node('Form', formProps(`{ "data": { "markdown": ${JSON.stringify(iframeMarkdown(html))} } }`, false), pageForm, null, [pageInner]));
  const wrap = put(prefix + 'PageWrap', node('Container', box(), prefix + 'PageWrap', null, [form]));
  put('ROOT', node('Screen', { ...box({ flexGrow: true, background: 'default', style: { minWidth: 0, maxWidth: '100%', overflowX: 'hidden' } }),
    flowsDelay: 0, removeOuterMargin: true, pageLoadDataFlowIds: [] }, prefix + 'Screen', null, [wrap, bridge]));
  (function link(id) { (design[id].nodes || []).forEach(c => { design[c].parent = id; link(c); }); })('ROOT');
  const flow = { name: `${title}: call ${apiFlow}`, description: `The page's requests (field ${B.req}) go to the flow ${apiFlow}; its answer goes to the field ${B.reply}, where the page reads it.`,
    flowDefinition: { id: B.flow, name: `${title}: call ${apiFlow}`, type: 'Screen', nodes: [
      { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['ctx'] } },
      { id: 'ctx', name: 'Parse the request', type: 'setContext', logging: LOG,
        data: { transform: '( $r := $eval($.req); { "rid": $r.__rid, "payload": $merge([$sift($r, function($v, $k) { $k != "__rid" }), { "userId": $.userId }]) } )', nextNodes: ['call'] } },
      { id: 'call', name: `Execute Flow: ${apiFlow}`, type: 'executeFlow', logging: LOG, data: { flowId: apiFlow, payloadTransform: '$state.context.payload', nextNodes: ['set'] } },
      setField('set', B.form, B.reply, '$string({ "__rid": $state.context.rid, "res": $ })', ['resp']),
      { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "__rid": $state.context.rid }', nextNodes: [] } }
    ] } };
  return { components: [{ type: 'canvas', name: title.replace(/[^A-Za-z0-9]/g, ''), tabTitle: title, props: { inlineWebFlows: [flow], design } }] };
}
