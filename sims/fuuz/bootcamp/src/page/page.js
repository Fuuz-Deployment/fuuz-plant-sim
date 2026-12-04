/* Bootcamp 301 page: the landing view (tabs: the courses with progress, and the prerequisites) and the course view
 * (steps on the left; the step on the right with its page link, screenshot, walkthrough, Name it exactly and Check my
 * work). It runs in the canvas screen's iframe (sims/fuuz/lib/canvas-page.mjs); its only server is the bootcampApi flow,
 * through FZ.call. window.__BC__ (build.mjs) says which view the screen opens on. */
(function () {
  'use strict';
  var C = window.__BC__ || {};
  var root = document.getElementById('root');
  var STATUS_LABEL = { pass: 'Passed', attested: 'Done', fail: 'Not yet', warn: 'Check', attest: 'Mark as done', open: 'Open' };
  var MARK_LABEL = { cutStart: 'I cut the uplink now', cutEnd: 'I restored the uplink now' };

  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function api(action, extra) {
    return FZ.call(Object.assign({ action: action }, extra || {}), action === 'prereqs' || action === 'check' ? 180000 : 90000).then(function (r) {
      if (!r) { throw new Error('bootcampApi ' + action + ' returned nothing'); }
      return r;
    });
  }
  function msg(e) { return (e && e.message) || String(e); }
  var TONE = { pass: 'ok', attested: 'ok', fail: 'error', warn: 'warning', attest: 'info', open: 'neutral' };
  function chip(status, label) { var s = status || 'open'; return window.FzKit.pill(label || STATUS_LABEL[s] || s, { tone: TONE[s] || 'neutral', variant: s === 'open' ? 'outline' : 'soft', dot: s !== 'open', size: 'sm' }); }
  function bar(pct) { return '<div class="bar"><div style="width:' + Math.max(0, Math.min(100, pct)) + '%"></div></div>'; }
  function resultBox(r) {
    var out = '<div class="card result"><div class="row">' + chip(r.status) + '<b>' + esc(r.title) + '</b></div>';
    if (r.detail) { out += '<div class="small">' + esc(r.detail) + '</div>'; }
    if (r.status !== 'pass' && r.fix) { out += '<div class="small muted"><b>How to fix:</b> ' + esc(r.fix) + '</div>'; }
    if (r.members && r.members.length) {
      out += '<ul>' + r.members.map(function (m) {
        return '<li><div class="row">' + chip(m.status) + '<span>' + esc(m.title) + (m.optional ? ' (optional)' : '') + '</span></div>'
          + (m.status !== 'pass' && m.detail ? '<div class="tiny muted">' + esc(m.detail) + '</div>' : '') + '</li>';
      }).join('') + '</ul>';
    }
    return out + '</div>';
  }
  function alertBox(text) { return text ? '<div class="alert">' + esc(text) + '</div>' : ''; }

  /* ---------- state ---------- */
  var S = { home: null, error: null, status: 'Loading the courses…', checks: null, checking: false, checkError: null, view: {} };
  var q = FZ.query(), askCourse = q.get('course'), askStep = q.get('step');
  if (askCourse) { S.view = { course: askCourse, step: askStep || undefined }; } else if (C.startView === 'course' && C.defaultCourse) { S.view = { course: C.defaultCourse }; }
  var K = null;   /* the open course: { id, course, steps, progress{}, sel, busy, error, result, rows, note } */

  function render() {
    if (S.error) {
      root.innerHTML = '<div class="pad">' + alertBox(S.error) + '<p class="small">Make sure you have the role ' + esc(C.roleName)
        + ' (Roles page: add yourself, refresh, then pick the role from the role menu) and that the Bootcamp 301 package is installed.</p>'
        + '<button class="btn" data-act="retry">Try again</button></div>';
    } else if (!S.home) {
      root.innerHTML = '<div class="pad"><p class="small">' + esc(S.status) + '</p><div class="bar busy"><div></div></div></div>';
    } else if (S.view.course) {
      root.innerHTML = renderCourse();
    } else {
      root.innerHTML = renderLanding();
    }
    FZ.fit();
  }

  /* ---------- landing ---------- */
  function renderLanding() {
    var home = S.home, byId = {};
    (S.checks || []).forEach(function (c) { byId[c.id] = c; });
    var shared = (home.prereqs.landing || []).map(function (id) { return byId[id]; }).filter(Boolean);
    var failing = shared.filter(function (c) { return c.status !== 'pass'; });
    var out = '<div class="page"><h1>Bootcamp 301</h1><p class="muted">Eleven integrations on the plant simulators, and an extra-credit EDI course. Each course walks you through the build step by step, tells you exactly what to name things, and checks your work.</p>';
    /* two tabs: Courses (default) and Prerequisites, so the course list is not pushed down by the checks */
    var problems = failing.filter(function (c) { return c.status === 'fail' || c.status === 'warn'; });
    var tab = S.tab === 'pre' ? 'pre' : 'courses';
    var preLabel = 'Prerequisites' + (S.checks ? (problems.length ? ' (' + problems.length + ' missing)' : ' (ready)') : S.checking ? ' (checking…)' : '');
    out += '<div class="tabs" role="tablist">'
      + '<button role="tab" class="tab' + (tab === 'courses' ? ' sel' : '') + '" aria-selected="' + (tab === 'courses') + '" data-act="tab" data-tab="courses">Courses</button>'
      + '<button role="tab" class="tab' + (tab === 'pre' ? ' sel' : '') + (problems.length ? ' bad' : '') + '" aria-selected="' + (tab === 'pre') + '" data-act="tab" data-tab="pre">' + esc(preLabel) + '</button></div>';
    if (tab === 'pre') {
      out += '<div class="card prereqs"><div class="row"><h2 class="grow">Prerequisites</h2>'
        + (S.checks ? '<span class="small muted">' + (shared.length - failing.length) + ' of ' + shared.length + ' ready</span>' : '')
        + '<button class="btn outline small" data-act="recheck"' + (S.checking ? ' disabled' : '') + '>' + (S.checking ? 'Checking…' : 'Check again') + '</button></div>'
        + '<p class="small muted">What every course needs: the gateway, the simulator packages and the simulators. Each course card on the Courses tab also says whether its own prerequisites are ready.</p>';
      if (S.checking) { out += '<div class="bar busy"><div></div></div>'; }
      out += alertBox(S.checkError);
      if (S.checks) { out += '<div class="grid">' + failing.concat(shared.filter(function (c) { return c.status === 'pass'; })).map(resultBox).join('') + '</div>'; }
      return out + '</div></div>';
    }
    if (problems.length || S.checkError) {
      out += '<div class="row small">' + chip('fail', problems.length ? problems.length + ' missing' : 'Check failed')
        + '<span>Some prerequisites are not ready.</span><button class="btn text small" data-act="tab" data-tab="pre">Open the Prerequisites tab</button></div>';
    }
    out += '<div class="grid courses">';
    out += home.courses.map(function (c) {
      var pre = byId[home.prereqs.courses[c.id]];
      var pct = c.stepCount ? Math.round(100 * (c.done || 0) / c.stepCount) : 0;
      var preChip = pre ? '<span title="' + esc(pre.detail || '') + '">' + chip(pre.status, pre.status === 'pass' ? 'Ready' : pre.status === 'attest' ? 'Confirm' : 'Missing') + '</span>'
        : chip('open', S.checking ? 'Checking' : 'Unknown');
      var missing = pre && pre.status !== 'pass' && pre.members ? '<div class="tiny muted">' + esc(pre.members.filter(function (m) { return m.status !== 'pass' && !m.optional; }).map(function (m) { return m.title; }).join(' · ')) + '</div>' : '';
      return '<div class="card course"><div class="grow"><div class="over">Course ' + c.number + ' · about ' + c.minutes + ' min</div><h3>' + esc(c.title) + '</h3>'
        + '<p class="small muted">' + esc(c.summary) + '</p>'
        + '<div class="row">' + bar(pct) + '<span class="tiny">' + (c.done || 0) + ' / ' + c.stepCount + ' steps</span></div>'
        + '<div class="row"><span class="tiny">Prerequisites:</span>' + preChip + '</div>' + missing + '</div>'
        + '<div><button class="btn" data-act="open" data-course="' + esc(c.id) + '">' + (c.done ? 'Continue' : 'Start') + '</button></div></div>';
    }).join('');
    return out + '</div></div>';
  }

  function runPrereqs() {
    S.checking = true; S.checkError = null; render();
    return api('prereqs').then(function (r) {
      if (!r.ok) { S.checkError = r.error || 'The checks did not run.'; }
      S.checks = r.results || [];
      if (r.probeError) { S.checkError = 'Some live probes failed: ' + r.probeError; }
    }).catch(function (e) { S.checkError = msg(e); }).then(function () { S.checking = false; render(); });
  }

  function start() {
    S.error = null; render();
    return api('home').then(function (h) {
      if (!h.needsSeed) { return h; }
      S.status = 'First visit: loading the course content into this tenant…'; render();
      return api('seed', {}).then(function (s) { if (!s.ok) { throw new Error('Could not load the course content (bootcampSeed).'); } return api('home'); });
    }).then(function (h) {
      if (!h.ok) { throw new Error(h.error || 'bootcampApi home failed'); }
      S.home = h; render();
      if (S.view.course) { loadCourse(S.view.course, S.view.step); }
      if (!S.checks && !S.checking) { runPrereqs(); }
    }).catch(function (e) { S.error = msg(e); render(); });
  }

  /* ---------- course ---------- */
  function done(p) { return !!p && (p.status === 'pass' || p.status === 'attested'); }
  function pageTitle(s) { return (s.page || '').replace(/([A-Z])/g, ' $1').replace(/^./, function (c) { return c.toUpperCase(); }); }

  function loadCourse(courseId, startStep) {
    K = { id: courseId, course: null, steps: [], progress: {}, sel: 0, busy: false, error: null, result: null, rows: null, note: null };
    render();
    return api('course', { courseId: courseId }).then(function (r) {
      if (!K || K.id !== courseId) { return; }
      if (!r.ok) { K.error = r.error || 'Could not load the course.'; render(); return; }
      K.course = r.course; K.steps = r.steps || [];
      (r.progress || []).forEach(function (p) { K.progress[p.stepId] = p; });
      var want = -1;
      if (startStep) { want = K.steps.findIndex(function (s) { return s.key === startStep; }); }
      if (want < 0) { want = K.steps.findIndex(function (s) { return !done(K.progress[s.id]); }); }
      select(want >= 0 ? want : 0);
    }).catch(function (e) { if (K && K.id === courseId) { K.error = msg(e); render(); } });
  }
  function select(i) {
    K.sel = i; K.note = null; K.rows = null; K.error = null;
    var st = K.steps[i], p = st ? K.progress[st.id] : null;
    K.result = p && p.detail && p.detail.status ? p.detail : null;
    render();
    window.scrollTo(0, 0);
  }

  function renderCourse() {
    if (!K || (!K.course && !K.error)) { return '<div class="pad"><div class="bar busy"><div></div></div></div>'; }
    if (K.error && !K.course) { return '<div class="pad">' + alertBox(K.error) + '<button class="btn text" data-act="back">Back to the courses</button></div>'; }
    var steps = K.steps, step = steps[K.sel], prog = step ? K.progress[step.id] : null, course = K.course;
    if (!step) { return '<div class="pad">' + alertBox('This course has no steps.') + '<button class="btn text" data-act="back">Back to the courses</button></div>'; }
    var doneCount = steps.filter(function (s) { return done(K.progress[s.id]); }).length;
    var isAttest = step.checkKind === 'attest' || (prog && (prog.status === 'attested' || prog.status === 'attest')) || (K.result && K.result.kind === 'attest');
    var out = '<div class="course-grid"><div class="card side"><button class="btn text small" data-act="back">← All courses</button>'
      + '<div class="over">Course ' + course.number + '</div><div class="ctitle">' + esc(course.title) + '</div>'
      + '<div class="row">' + bar(steps.length ? 100 * doneCount / steps.length : 0) + '<span class="tiny">' + doneCount + ' / ' + steps.length + '</span></div><ul class="steps">';
    out += steps.map(function (s, i) {
      return '<li class="' + (i === K.sel ? 'sel' : '') + '" data-act="step" data-i="' + i + '"><div class="grow"><div>' + esc(s.number + '. ' + s.title) + '</div>'
        + (s.minutes ? '<div class="tiny muted">' + s.minutes + ' min</div>' : '') + '</div>' + chip(K.progress[s.id] ? K.progress[s.id].status : 'open') + '</li>';
    }).join('') + '</ul></div><div class="main">';
    out += '<div class="row top"><div class="grow"><div class="over">Step ' + step.number + ' of ' + (steps.length - 1) + (step.minutes ? ' · ' + step.minutes + ' min' : '') + '</div><h2>' + esc(step.title) + '</h2></div>';
    if (step.deepLink) {
      out += '<div class="link"><button class="btn" data-act="go">Open ' + esc(step.page ? pageTitle(step) : 'the page') + '</button><div class="tiny muted">' + esc(step.deepLink)
        + (step.routeConfirmed === false ? ' (path not yet confirmed)' : '') + '</div></div>';
    }
    out += '</div>';
    if (step.image) { out += '<img class="shot" src="' + esc(step.image) + '" alt="' + esc(step.shot && step.shot.show ? step.shot.show : step.title) + '">'; }
    else if (step.screenshot) { out += '<div class="card dashed"><div class="tiny">Screenshot coming: ' + esc(step.screenshot) + '</div>' + (step.shot && step.shot.show ? '<div class="small">What you should see: ' + esc(step.shot.show) + '</div>' : '') + '</div>'; }
    out += '<div class="bc-md">' + (step.html || '') + '</div>';
    if (step.nameIt && step.nameIt.length) {
      out += '<div class="card nameit"><div class="ctitle">Name it exactly</div><div class="tiny muted">The checks look for these names. Copy them; do not retype.</div><table>'
        + step.nameIt.map(function (r, i) {
          return '<tr><td>' + esc(r.record) + '</td><td class="muted">' + esc(r.field) + '</td><td><code>' + esc(r.value) + '</code></td><td class="copy"><button class="btn text small" data-act="copy" data-i="' + i + '" title="Copy">Copy</button></td></tr>';
        }).join('') + '</table></div>';
    }
    if (step.actions && step.actions.length) {
      out += '<div class="card"><div class="row">' + step.actions.map(function (k) { return '<button class="btn outline warn" data-act="mark" data-kind="' + esc(k) + '"' + (K.busy ? ' disabled' : '') + '>' + esc(MARK_LABEL[k] || k) + '</button>'; }).join('')
        + '</div>' + (K.note ? '<div class="small">' + esc(K.note) + '</div>' : '') + '</div>';
    }
    out += '<div class="card"><div class="row wr"><button class="btn ok" data-act="check"' + (K.busy ? ' disabled' : '') + '>' + (K.busy ? 'Checking…' : 'Check my work') + '</button>';
    if (isAttest) { out += '<label class="row"><input type="checkbox" data-act="attest"' + (prog && prog.status === 'attested' ? ' checked' : '') + (K.busy ? ' disabled' : '') + '> Mark as done</label>'; }
    out += '<span class="grow"></span><button class="btn text small" data-act="evidence">What my flows recorded</button>'
      + '<button class="btn text small" data-act="prev"' + (K.sel === 0 ? ' disabled' : '') + '>Previous</button>'
      + '<button class="btn outline small" data-act="next"' + (K.sel >= steps.length - 1 ? ' disabled' : '') + '>Next step</button></div>';
    out += alertBox(K.error);
    if (K.result) { out += resultBox(K.result); }
    if (K.rows) {
      out += '<pre class="rows">' + esc(K.rows.length ? K.rows.map(function (r) { return r.receivedAt + '  ' + r.kind + (r.ok === false ? ' (ok false)' : '') + '  ' + JSON.stringify(r.data); }).join('\n') : 'Nothing recorded for this course yet.') + '</pre>';
    }
    return out + '</div></div></div>';
  }

  function stepAction(action, extra, apply) {
    var step = K.steps[K.sel]; if (!step || K.busy) { return; }
    K.busy = true; K.error = null; render();
    api(action, Object.assign({ stepId: step.id }, extra || {})).then(function (r) {
      if (!r.ok) { K.error = r.error || (action === 'check' ? 'The check did not run.' : 'Not saved.'); return; }
      apply(r, step);
    }).catch(function (e) { K.error = msg(e); }).then(function () { K.busy = false; render(); });
  }

  /* ---------- events ---------- */
  root.addEventListener('click', function (ev) {
    var t = ev.target.closest('[data-act]'); if (!t || t.disabled) { return; }
    var act = t.getAttribute('data-act');
    if (act === 'retry') { start(); }
    else if (act === 'recheck') { runPrereqs(); }
    else if (act === 'tab') { S.tab = t.getAttribute('data-tab'); render(); }
    else if (act === 'open') { S.view = { course: t.getAttribute('data-course') }; loadCourse(S.view.course); }
    else if (act === 'back') { S.view = {}; K = null; render(); start(); }
    else if (act === 'step') { select(Number(t.getAttribute('data-i'))); }
    else if (act === 'prev') { select(K.sel - 1); }
    else if (act === 'next') { select(K.sel + 1); }
    else if (act === 'go') { FZ.open((FZ.origin() || C.tenantUrl) + K.steps[K.sel].deepLink); }
    else if (act === 'copy') {
      var row = K.steps[K.sel].nameIt[Number(t.getAttribute('data-i'))];
      FZ.copy(row.value).then(function () { t.textContent = 'Copied'; setTimeout(function () { t.textContent = 'Copy'; }, 1200); }, function () {
        /* no clipboard access: select the value so Ctrl+C copies it */
        var code = t.closest('tr').querySelector('code'), r = document.createRange();
        r.selectNodeContents(code); var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        t.textContent = 'Ctrl+C';
      });
    }
    else if (act === 'check') { stepAction('check', {}, function (r, step) { K.result = r.result; K.progress[step.id] = r.progress; }); }
    else if (act === 'mark') {
      var kind = t.getAttribute('data-kind'); K.busy = true; render();
      api('mark', { courseId: K.id, kind: kind }).then(function (r) { K.note = r.ok ? (MARK_LABEL[kind] || kind) + ': recorded at ' + new Date().toLocaleTimeString() + '.' : (r.error || 'Not recorded.'); })
        .catch(function (e) { K.error = msg(e); }).then(function () { K.busy = false; render(); });
    }
    else if (act === 'evidence') { api('evidence', { courseId: K.id }).then(function (r) { K.rows = r.rows || []; render(); }).catch(function (e) { K.error = msg(e); render(); }); }
  });
  root.addEventListener('change', function (ev) {
    var t = ev.target; if (t.getAttribute('data-act') !== 'attest') { return; }
    stepAction('attest', { done: t.checked }, function (r, step) { K.progress[step.id] = r.progress; K.result = r.result; });
  });

  start();
})();
