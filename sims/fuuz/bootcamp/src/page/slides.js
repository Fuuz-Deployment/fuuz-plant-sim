/* Bootcamp 301 Slides: the theory deck (sims/fuuz/bootcamp/deck), one slide at a time with its narration under it.
 * Three ways to use it:
 *   on your own      page with the buttons or the arrow keys; the screen remembers your slide
 *   follow trainer   when someone presents, the page follows their slide (the live session, polled every few seconds)
 *   present          you drive the live session; your notes also show the trainer cues
 * It runs in the canvas screen's iframe (sims/fuuz/lib/canvas-page.mjs); its only server is the bootcampApi flow,
 * through FZ.call (actions slides, slide, slideSeed, session, present, stopPresenting). */
(function () {
  'use strict';
  var C = window.__BC__ || {};
  var root = document.getElementById('root');
  var P = window.parent, PD = null; try { PD = P.document; } catch (e) { PD = null; }
  var KEY = 'bc-slides-last';

  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function msg(e) { return (e && e.message) || String(e); }
  function api(action, extra) {
    return FZ.call(Object.assign({ action: action }, extra || {}), action === 'slideSeed' ? 180000 : 60000).then(function (r) {
      if (!r) { throw new Error('bootcampApi ' + action + ' returned nothing'); }
      return r;
    });
  }
  function paras(t) { return String(t || '').split(/\n\s*\n/).map(function (p) { return p.trim() ? '<p>' + esc(p.replace(/\s*\n\s*/g, ' ')) + '</p>' : ''; }).join(''); }
  function store(k, v) { try { if (v == null) { P.localStorage.removeItem(k); } else { P.localStorage.setItem(k, v); } } catch (e) { /* no storage */ } }
  function stored(k) { try { return P.localStorage.getItem(k); } catch (e) { return null; } }

  /* ---------- state ---------- */
  var S = {
    slides: null, error: null, status: 'Loading the slides…', cur: 0, images: {}, loading: {},
    mode: 'self',            /* self | follow | present */
    session: null,           /* the live session as last read */
    left: false,             /* following, then moved away from the trainer's slide */
    notes: stored('bc-slides-notes') !== 'off', busy: null, note: null, followSeconds: 3, polling: false
  };

  function live(s) { return !!(s && s.active && !s.mine && (s.idleSeconds == null || s.idleSeconds < (C.takeOverMinutes || 15) * 60)); }

  /* ---------- render ---------- */
  function render() {
    if (S.error) {
      root.innerHTML = '<div class="pad">' + '<div class="alert">' + esc(S.error) + '</div><p class="small">Make sure you have the role ' + esc(C.roleName)
        + ' and that the Bootcamp 301 package is installed.</p><button class="btn" data-act="retry">Try again</button></div>';
      FZ.fit(); return;
    }
    if (!S.slides) { root.innerHTML = '<div class="pad"><p class="small">' + esc(S.status) + '</p><div class="bar busy"><div></div></div></div>'; FZ.fit(); return; }
    var sl = S.slides[S.cur], n = S.cur + 1, total = S.slides.length, img = S.images[n];
    var out = '<div class="deck' + (S.notes ? '' : ' no-notes') + '">';

    /* top bar: where you are, the mode, the controls */
    out += '<div class="topbar"><div class="grow"><div class="over">Bootcamp 301 · ' + esc(sl.sectionNumber ? 'Section ' + sl.sectionNumber + ' · ' : '') + esc(sl.sectionTitle) + '</div>'
      + '<h2>' + esc(sl.title) + '</h2></div><div class="row wr ctl">';
    if (S.mode === 'present') {
      out += '<span class="badge live">Presenting</span><button class="btn outline small" data-act="stop">Stop presenting</button>';
    } else if (S.mode === 'follow') {
      out += '<label class="row tog"><input type="checkbox" data-act="follow" checked> Follow trainer</label>';
    } else {
      if (live(S.session)) { out += '<label class="row tog"><input type="checkbox" data-act="follow"> Follow trainer</label>'; }
      out += '<button class="btn outline small" data-act="present" title="Show your slide to everyone who follows the trainer">Present</button>';
    }
    out += '<button class="btn text small" data-act="notes" aria-pressed="' + S.notes + '">' + (S.notes ? 'Hide notes' : 'Notes') + '</button>'
      + '<button class="btn text small" data-act="full" title="Full screen (F)">Full screen</button></div></div>';

    /* banners */
    if (S.mode === 'follow') { out += '<div class="banner">Following the trainer. Page away at any time to go at your own pace.</div>'; }
    else if (S.left && live(S.session)) { out += '<div class="banner">You left the trainer\'s slide. <button class="btn text small" data-act="rejoin">Back to the trainer (slide ' + S.session.slide + ')</button></div>'; }
    if (S.busy) {
      out += '<div class="banner warn">' + esc(S.busy) + ' <button class="btn outline small" data-act="takeover">Take over</button> <button class="btn text small" data-act="cancelBusy">Cancel</button></div>';
    }
    if (S.note) { out += '<div class="alert">' + esc(S.note) + '</div>'; }

    /* the slide */
    out += '<div class="stage" data-act="stage">' + (img ? '<img src="' + esc(img) + '" alt="' + esc(sl.title) + '">' : '<div class="ph"><div class="bar busy"><div></div></div></div>') + '</div>';

    /* navigation */
    var sections = [], seen = {};
    S.slides.forEach(function (s, i) { if (!seen[s.sectionId]) { seen[s.sectionId] = true; sections.push({ i: i, title: s.sectionTitle, num: s.sectionNumber }); } });
    out += '<div class="nav"><button class="btn outline" data-act="prev"' + (n <= 1 ? ' disabled' : '') + '>← Previous</button>'
      + '<select data-act="section" aria-label="Jump to a section">' + sections.map(function (x) {
        return '<option value="' + x.i + '"' + (x.title === sl.sectionTitle ? ' selected' : '') + '>' + esc((x.num ? x.num + '. ' : '') + x.title) + '</option>';
      }).join('') + '</select>'
      + '<span class="count">' + n + ' / ' + total + '</span>'
      + '<button class="btn" data-act="next"' + (n >= total ? ' disabled' : '') + '>Next →</button></div>';

    /* notes: the narration, and the trainer cues while presenting */
    if (S.notes) {
      out += '<div class="card notes"><div class="over">Notes</div>' + (paras(sl.notes) || '<p class="muted">No notes for this slide.</p>');
      if (S.mode === 'present' && sl.trainer) { out += '<div class="cue"><div class="over">For the trainer</div>' + paras(sl.trainer) + '</div>'; }
      out += '</div>';
    }
    root.innerHTML = out + '</div>';
    FZ.fit();
  }

  /* ---------- slides and images ---------- */
  function image(n) {
    if (S.images[n] || S.loading[n] || !S.slides || n < 1 || n > S.slides.length) { return Promise.resolve(); }
    S.loading[n] = api('slide', { number: n }).then(function (r) {
      if (r.ok && r.image) { S.images[n] = r.image; }
    }).catch(function () { /* shown as loading; the next visit tries again */ }).then(function () { delete S.loading[n]; });
    return S.loading[n];
  }
  /* show slide i (0-based): load its image, then the next one in the background */
  function show(i, why) {
    if (!S.slides) { return; }
    i = Math.max(0, Math.min(S.slides.length - 1, i));
    S.cur = i; S.note = null;
    if (S.mode !== 'follow') { store(KEY, String(i + 1)); }
    render();
    var n = i + 1;
    image(n).then(function () { if (S.cur === i) { render(); } return image(n + 1); });
    if (S.mode === 'present' && why !== 'session') { sendPresent(n, false); }
  }
  function go(i) {
    if (S.mode === 'follow') { S.mode = 'self'; S.left = true; }
    show(i);
  }

  /* ---------- live session ---------- */
  var presentTimer = null;
  function sendPresent(n, takeOver) {
    clearTimeout(presentTimer);
    presentTimer = setTimeout(function () {
      api('present', { slide: n, takeOver: !!takeOver }).then(function (r) {
        if (r.ok) { S.session = r.session; S.busy = null; if (S.mode !== 'present') { S.mode = 'present'; } render(); return; }
        if (r.busy) { S.mode = 'self'; S.session = r.session; S.busy = 'Someone else is presenting' + (r.session && r.session.idleSeconds != null ? ' (last moved ' + ago(r.session.idleSeconds) + ' ago)' : '') + '.'; render(); return; }
        S.note = r.error || 'Could not present.'; render();
      }).catch(function (e) { S.note = msg(e); render(); });
    }, takeOver === undefined ? 0 : 250);
  }
  function ago(s) { return s < 90 ? s + ' s' : Math.round(s / 60) + ' min'; }
  function follow(on) {
    if (on) { S.mode = 'follow'; S.left = false; poll(true); }
    else { S.mode = 'self'; S.left = false; }
    render();
  }
  /* read the session: every few seconds while following, now and then otherwise (to offer Follow trainer) */
  function poll(force) {
    if (S.polling || !S.slides) { return; }
    if (!force && Object.keys(S.loading).length) { return; }
    S.polling = true;
    api('session').then(function (r) {
      var was = S.session; S.session = r.session || null;
      if (S.mode === 'follow') {
        if (!live(S.session)) { S.mode = 'self'; S.note = 'The trainer stopped presenting. You can page on your own.'; render(); }
        else if (S.session.slide - 1 !== S.cur) { show(S.session.slide - 1, 'session'); }
      } else if (S.mode === 'self' && live(S.session) !== live(was)) { render(); }
      else if (S.mode === 'present' && S.session && !S.session.mine) { S.mode = 'self'; S.note = 'Someone else took over the presentation.'; render(); }
    }).catch(function () { /* try again on the next tick */ }).then(function () { S.polling = false; });
  }
  var tick = 0;
  setInterval(function () {
    tick++;
    var every = S.mode === 'follow' ? 1 : 5;   /* x followSeconds */
    if (tick % every === 0) { poll(false); }
  }, 1000 * (C.followSeconds || 3));

  /* ---------- full screen: the hosting frame, from the app's document ---------- */
  function fsEl() { return PD ? (PD.fullscreenElement || PD.webkitFullscreenElement) : (document.fullscreenElement || null); }
  function full() {
    var fe = window.frameElement;
    if (fsEl()) { (PD.exitFullscreen || PD.webkitExitFullscreen).call(PD); return; }
    var el = fe || document.documentElement;
    var req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (req) { try { var p = req.call(el); if (p && p.catch) { p.catch(function () { S.note = 'Full screen is not allowed here. Use your browser\'s full screen (F11).'; render(); }); } } catch (e) { S.note = 'Full screen is not allowed here.'; render(); } }
  }
  function onFs() { document.documentElement.classList.toggle('fs', !!fsEl()); FZ.fit(); }
  if (PD) { PD.addEventListener('fullscreenchange', onFs); PD.addEventListener('webkitfullscreenchange', onFs); }

  /* ---------- start ---------- */
  function start() {
    S.error = null; render();
    return api('slides').then(function (r) {
      if (!r.needsSeed) { return r; }
      S.status = 'First visit: loading the slides into this tenant…'; render();
      return api('slideSeed').then(function (x) { if (!x.ok) { throw new Error('Could not load the slides (bootcampSlideSeed).'); } return api('slides'); });
    }).then(function (r) {
      if (!r.ok) { throw new Error(r.error || 'bootcampApi slides failed'); }
      if (!r.slides || !r.slides.length) { throw new Error('No slides stored. Run bootcampSlideSeed.'); }
      S.slides = r.slides; S.session = r.session || null; S.followSeconds = r.followSeconds || 3;
      var q = FZ.query(), want = Number(q.get('slide')) || Number(stored(KEY)) || 1;
      if (S.session && S.session.active && S.session.mine) { S.mode = 'present'; want = S.session.slide; }
      else if (live(S.session) && !q.get('slide')) { S.mode = 'follow'; want = S.session.slide; }
      show(want - 1, 'start');
    }).catch(function (e) { S.error = msg(e); render(); });
  }

  /* ---------- events ---------- */
  root.addEventListener('click', function (ev) {
    var t = ev.target.closest('[data-act]'); if (!t || t.disabled) { return; }
    var act = t.getAttribute('data-act');
    if (act === 'retry') { start(); }
    else if (act === 'prev') { go(S.cur - 1); }
    else if (act === 'next' || act === 'stage') { go(S.cur + 1); }
    else if (act === 'notes') { S.notes = !S.notes; store('bc-slides-notes', S.notes ? null : 'off'); render(); }
    else if (act === 'full') { full(); }
    else if (act === 'present') { sendPresent(S.cur + 1, false); }
    else if (act === 'takeover') { sendPresent(S.cur + 1, true); }
    else if (act === 'cancelBusy') { S.busy = null; render(); }
    else if (act === 'stop') { api('stopPresenting').then(function () { S.mode = 'self'; S.session = null; render(); }).catch(function (e) { S.note = msg(e); render(); }); }
    else if (act === 'rejoin') { follow(true); }
  });
  root.addEventListener('change', function (ev) {
    var t = ev.target, act = t.getAttribute('data-act');
    if (act === 'follow') { follow(t.checked); }
    else if (act === 'section') { go(Number(t.value)); }
  });
  function onKey(ev) {
    var tag = (ev.target && ev.target.tagName) || '';
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) || !S.slides || ev.ctrlKey || ev.metaKey || ev.altKey) { return; }
    var k = ev.key;
    if ((k === 'ArrowRight' || k === 'PageDown' || k === ' ')) { ev.preventDefault(); go(S.cur + 1); }
    else if ((k === 'ArrowLeft' || k === 'PageUp')) { ev.preventDefault(); go(S.cur - 1); }
    else if (k === 'Home') { go(0); }
    else if (k === 'End') { go(S.slides.length - 1); }
    else if (k === 'f' || k === 'F') { full(); }
    else if (k === 'n' || k === 'N') { S.notes = !S.notes; store('bc-slides-notes', S.notes ? null : 'off'); render(); }
  }
  document.addEventListener('keydown', onKey);
  /* keys pressed while the app (not the frame) has focus, on this screen only */
  if (PD) { PD.addEventListener('keydown', function (ev) { if (window.frameElement && PD.contains(window.frameElement)) { onKey(ev); } }); }

  start();
})();
