import React, { useEffect, useMemo, useState } from 'react';
import { useConsole } from '../lib/console.js';
import { usePoll } from '../lib/refresh.js';
import { sim, describeError } from '../lib/api.js';
import { int } from '../lib/format.js';
import { Badge, Banner, Dialog, Icon, ModeBadge, Segmented, StatusBadge } from '../components/ui.jsx';

/* Plant: the front door. One question: which plant should the simulator run?
 *   #plant            plant-type cards (GET /plant-types) + the active plant with its tag-list export
 *   #plant/<id>?size= preview: binding tree (existing vs proposed), machines, Apply (POST /plant)
 */
export default function Plant() {
  const { route } = useConsole();
  const id = route.rest[0];
  /* keyed: a different plant type is a fresh preview (no dialog or apply result carried over) */
  return id ? <Preview key={id} id={id} sizeParam={route.params.get('size')} /> : <Catalog />;
}

const SIZE_ORDER = ['S', 'M', 'L'];
const PROBLEM_KIND = { profile: 'Plant', archetype: 'Machine type', binding: 'Binding' };
const sizesOf = t => SIZE_ORDER.filter(s => t?.sizes?.[s]);

/* ── catalogue ─────────────────────────────────────────────────────────────────────────────── */
function Catalog() {
  const { types, plant, go } = useConsole();
  const list = types.data || [];
  const problems = usePoll(() => sim.plantProblems(), []).data || [];
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Plant</h1>
          <div className="question">Which plant should the simulator run? Pick a type to see what it binds to in mesIsa95, then apply it.</div>
        </div>
      </div>
      <ActivePlantPanel />
      <div className="section-title">Plant types</div>
      {problems[0]?.kind === 'catalogue' ? <Banner kind="error">{problems[0].message}</Banner> : problems.length ? (
        <div style={{ marginBottom: 16 }}><Banner kind="warn">
          <div>
            <b>{problems.length === 1 ? 'One of your own files cannot be used.' : problems.length + ' of your own files cannot be used.'}</b> Correct or remove {problems.length === 1 ? 'it' : 'them'} in your plants folder. Everything else works as usual.
            <ul style={{ margin: '6px 0 0', paddingLeft: 20 }}>
              {problems.map((p, i) => <li key={i} style={{ overflowWrap: 'anywhere' }}><b>{PROBLEM_KIND[p.kind]}{p.id ? ' ' + p.id : ''}</b>: {p.message}{p.file ? <div className="faint mono" style={{ fontSize: 12 }}>{p.file}</div> : null}</li>)}
            </ul>
          </div>
        </Banner></div>
      ) : null}
      {types.error && !types.data ? <Banner kind="error">{describeError({ message: types.error })}</Banner> : null}
      {!types.data && !types.error ? <div className="type-grid">{[0, 1, 2].map(i => <div key={i} className="card skeleton" style={{ height: 260 }} />)}</div> : null}
      <div className="type-grid">
        {list.map(t => {
          const active = plant?.type === t.id;
          return (
            <button key={t.id} type="button" className={'card type-card' + (active ? ' is-active' : '')}
                    onClick={() => go('#plant/' + encodeURIComponent(t.id) + (active ? '?size=' + plant.size : ''))}
                    aria-label={'Preview ' + t.name}>
              <div className="top">
                <h2>{t.name}</h2>
                {active ? <Badge kind="active">Active · {plant.size}</Badge> : null}
              </div>
              <div className="tagline">{t.card?.tagline || t.description}</div>
              <div className="meta">
                {t.custom ? <Badge kind="custom" title="Your own plant type, from your plants folder">Custom</Badge> : null}
                {t.bound ? <Badge kind="bound" title="Has a binding to mesIsa95 Equipment codes">Bound</Badge>
                  : <Badge kind="unbound" title="No binding file yet: codes are profile keys">Unbound</Badge>}
                {t.error ? <Badge kind="proposed" title={t.error}>Needs correcting</Badge> : null}
                <Badge kind="neutral" title="Unit of work">{t.unitOfWork?.label || t.unitOfWork?.kind}</Badge>
              </div>
              <table className="dense sizes-table" aria-label={t.name + ' sizes'}>
                <thead><tr><th>Size</th><th className="r">Machines</th><th className="r">Tags</th><th className="r" title="Estimated samples per second">Samples/s</th><th className="r" title="Codes that would be created in the MES (Phase F, with approval)">Proposed</th></tr></thead>
                <tbody>
                  {sizesOf(t).map(s => {
                    const c = t.sizes[s];
                    return (
                      <tr key={s}>
                        <td><b>{s}</b></td>
                        <td className="r">{int(c.machines)}</td>
                        <td className="r">{int(c.tags)}</td>
                        <td className="r">{int(c.estSamplesPerSec)}</td>
                        <td className="r" style={{ color: c.proposed ? 'var(--warn)' : undefined }}>{t.bound ? int(c.proposed) : '–'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <span className="open">Preview binding and apply →</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

/* The running plant and the gateway subscription lists for it. */
function ActivePlantPanel() {
  const { plant, plantKey, typeName, health } = useConsole();
  const detail = usePoll(() => (plant ? sim.plant() : Promise.resolve(null)), [plantKey]);
  if (!plant) {
    return health.error
      ? <Banner kind="error">{describeError({ message: health.error })}</Banner>
      : health.data?.plantError ? <Banner kind="error">{health.data.plantError}</Banner>
        : <Banner kind="info">No plant is active. Pick a plant type below and apply it.</Banner>;
  }
  const c = detail.data?.counts;
  return (
    <div className="card active-plant">
      <div className="what">
        <span className="faint" style={{ fontSize: 12 }}>Running now</span>
        <span className="t">{typeName(plant.type)} <span className="faint">· size {plant.size} · seed <span className="mono">{plant.seed}</span></span></span>
        {c ? <span className="muted num">{int(c.machines)} machines · {int(c.modules)} modules · {int(c.tags)} tags · {int(c.estSamplesPerSec)} samples/s</span> : null}
      </div>
      <TagExport counts={c} />
    </div>
  );
}

function TagExport({ counts, type, size }) {
  /* the active plant's lists, or (type + size) a plant that has not been applied yet */
  const url = (sub, format) => (type ? sim.typeTagsUrl(type, { size, format, subscription: sub }) : sim.tagsUrl({ format, subscription: sub }));
  const link = (sub, format) => (
    <a className="btn small" href={url(sub, format)} download={(type ? type + '-' + size + '-' : 'plant-sim-') + 'sub' + sub + '-tags.' + format}
       title={'Download the subscription ' + sub + ' tag list as ' + format.toUpperCase()}>
      <Icon name="download" size={16} />{format.toUpperCase()}
    </a>
  );
  return (
    <div className="export" aria-label="Tag-list export">
      <span className="export-group"><span className="lbl">Sub A raw{counts ? ' · ' + int(counts.subscriptionA) : ''}</span>{link('A', 'csv')}{link('A', 'json')}</span>
      <span className="export-group"><span className="lbl">Sub B facts{counts ? ' · ' + int(counts.subscriptionB) : ''}</span>{link('B', 'csv')}{link('B', 'json')}</span>
    </div>
  );
}

/* ── preview ───────────────────────────────────────────────────────────────────────────────── */
function Preview({ id, sizeParam }) {
  const { types, plant, go, typeName } = useConsole();
  const type = (types.data || []).find(t => t.id === id);
  const sizes = sizesOf(type);
  const size = sizeParam && (!type || type.sizes[sizeParam]) ? sizeParam : (plant?.type === id ? plant.size : sizes.includes('M') ? 'M' : sizes[0]);
  const [state, setState] = useState({ data: null, error: null, loading: true });

  useEffect(() => {
    if (!size) { return; }
    let off = false;
    setState(s => ({ ...s, loading: true }));
    sim.preview(id, size).then(d => !off && setState({ data: d, error: null, loading: false }))
      .catch(e => !off && setState({ data: null, error: describeError(e), loading: false }));
    return () => { off = true; };
  }, [id, size]);

  const p = state.data;
  const isActive = plant?.type === id && plant?.size === size;
  const setSize = s => go('#plant/' + encodeURIComponent(id) + '?size=' + s);

  return (
    <>
      <div className="crumbs">
        <button type="button" onClick={() => go('#plant')}>Plant types</button><span>›</span><span>{type?.name || typeName(id)}</span>
      </div>
      <div className="page-head">
        <div>
          <h1>{type?.name || id}</h1>
          <div className="question">What would this plant create and bind to in mesIsa95? Check the codes, then apply.</div>
        </div>
        <div className="actions">
          {isActive ? <Badge kind="active">Active</Badge> : null}
          {sizes.length > 1 ? <Segmented label="Size" value={size} onChange={setSize} options={sizes.map(s => ({ value: s, label: 'Size ' + s, title: type.sizes[s].machines + ' machines' }))} /> : null}
        </div>
      </div>
      {type?.description ? <p className="muted" style={{ marginTop: 0, maxWidth: 900 }}>{type.description}</p> : null}
      {state.error ? <Banner kind="error">{state.error}</Banner> : null}
      {!p && state.loading ? <div className="card skeleton" style={{ height: 320 }} /> : null}
      {p ? (
        <div className="stack">
          <CountsStrip c={p.counts} bound={type?.bound !== false && p.site?.status !== 'unbound'} />
          {p.site?.status === 'unbound' ? (
            <Banner kind="warn"><span><b>Unbound.</b> This plant type has no binding file yet, so every code below is a profile key and matches nothing in mesIsa95. It still runs; the gateway would subscribe to these keys.</span></Banner>
          ) : null}
          <div className="preview-grid">
            <BindingTree p={p} />
            <div className="preview-side">
              <ApplyPanel key={size} id={id} size={size} name={type?.name || id} counts={p.counts} isActive={isActive} />
              {!isActive ? (
                <section className="card card-pad stack" aria-label="Prepare subscriptions">
                  <div><h2 className="h2">Prepare the gateway subscriptions</h2><div className="faint" style={{ fontSize: 12, marginTop: 4 }}>The tag lists this plant will publish, before you apply it.</div></div>
                  <TagExport counts={p.counts} type={id} size={size} />
                </section>
              ) : null}
            </div>
          </div>
          <MachinesTable machines={p.machines} />
        </div>
      ) : null}
    </>
  );
}

function CountsStrip({ c, bound }) {
  const items = [
    ['Machines', c.machines], ['Modules', c.modules], ['Tags', c.tags], ['Samples/s', c.estSamplesPerSec],
    ['Sub A', c.subscriptionA], ['Sub B', c.subscriptionB], ['5-min push', c.push5m]
  ];
  return (
    <div className="card counts-strip" aria-label="Plant size">
      {items.map(([k, v]) => <div key={k} className="c"><span className="v">{int(v)}</span><span className="k">{k}</span></div>)}
      {bound ? <div className="c proposed"><span className="v">{int(c.proposed)}</span><span className="k">Proposed codes</span></div> : null}
    </div>
  );
}

/* ── hierarchy binding tree ───────────────────────────────────────────────────────────────── */
const LEVEL_LABEL = { EquipmentModule: 'Module', ControlModule: 'Control module', ProductionLine: 'Line', WorkCell: 'Cell', WorkCenter: 'Work center', ProcessCell: 'Process cell', StorageUnit: 'Storage', ProductionUnit: 'Prod. unit' };
const lvl = l => LEVEL_LABEL[l] || l;
const isModule = n => n.level === 'EquipmentModule' || n.level === 'ControlModule';

function BindingTree({ p }) {
  const [proposedOnly, setProposedOnly] = useState(false);
  const [open, setOpen] = useState({});

  const { roots, kids, hasProposed } = useMemo(() => {
    const k = new Map();
    for (const n of p.nodes) { if (!k.has(n.parentCode)) { k.set(n.parentCode, []); } k.get(n.parentCode).push(n); }
    const hp = new Map();
    const walk = n => { const sub = (k.get(n.code) || []).map(walk).some(Boolean); const v = n.status === 'proposed' || sub; hp.set(n.code, v); return v; };
    const r = k.get(p.site.code) || [];
    r.forEach(walk);
    return { roots: r, kids: k, hasProposed: hp };
  }, [p]);

  const totals = useMemo(() => ({
    existing: p.nodes.filter(n => n.status === 'existing').length + [p.enterprise, p.site].filter(x => x.status === 'existing').length,
    proposed: p.nodes.filter(n => n.status === 'proposed').length + [p.enterprise, p.site].filter(x => x.status === 'proposed').length
  }), [p]);

  /* WorkUnits start collapsed (their modules summarised); everything above starts open */
  const isOpen = n => (n.code in open ? open[n.code] : proposedOnly ? true : !(kids.get(n.code) || []).every(isModule));
  const toggle = n => setOpen(o => ({ ...o, [n.code]: !isOpen(n) }));

  const rows = [];
  const push = (n, depth) => {
    if (proposedOnly && !hasProposed.get(n.code)) { return; }
    const children = (kids.get(n.code) || []).filter(c => !proposedOnly || hasProposed.get(c.code));
    const expanded = children.length > 0 && isOpen(n);
    const summary = !expanded && children.length ? summarize(children) : null;
    rows.push(<TreeRow key={n.code} n={n} depth={depth} expandable={children.length > 0} expanded={expanded} onToggle={() => toggle(n)} summary={summary} />);
    if (expanded) { children.forEach(c => push(c, depth + 1)); }
  };
  roots.forEach(n => push(n, 2));

  return (
    <section className="card" aria-label="Hierarchy binding">
      <div className="card-head">
        <h2>Hierarchy binding</h2>
        <span className="hint num">{int(totals.existing)} existing · {int(totals.proposed)} proposed</span>
        <div className="right">
          <label className="switch"><input type="checkbox" checked={proposedOnly} onChange={e => setProposedOnly(e.target.checked)} />Proposed only</label>
        </div>
      </div>
      <div className="legend-note">
        <span className="row"><StatusBadge status="existing" /> already in mesIsa95</span>
        <span className="row"><StatusBadge status="proposed" /> would be created in the MES in Phase F, only with approval</span>
      </div>
      <div className="tree" role="tree" aria-label="Enterprise › Site › Area › Line › Cell › WorkUnit › Module">
        <TreeRow n={{ ...p.enterprise, level: 'Enterprise', name: '' }} depth={0} />
        <TreeRow n={{ ...p.site, level: 'Site', name: '' }} depth={1} />
        {rows}
        {proposedOnly && !rows.length ? <div className="empty">Nothing proposed: every code already exists in mesIsa95.</div> : null}
      </div>
    </section>
  );
}

function summarize(children) {
  const mods = children.filter(isModule);
  const proposed = children.filter(c => c.status === 'proposed').length;
  const noun = mods.length === children.length ? (children.length === 1 ? 'module' : 'modules') : (children.length === 1 ? 'child' : 'children');
  return children.length + ' ' + noun + (proposed ? ' · ' + proposed + ' proposed' : '');
}

function TreeRow({ n, depth, expandable, expanded, onToggle, summary }) {
  return (
    <div className={'tnode ' + (n.status || '')} role="treeitem" aria-expanded={expandable ? expanded : undefined} aria-level={depth + 1}
         style={{ paddingLeft: 'calc(8px + ' + depth + ' * var(--indent, 20px))' }}>
      {expandable ? (
        <button type="button" className="chev" onClick={onToggle} aria-label={(expanded ? 'Collapse ' : 'Expand ') + n.code}>
          <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={18} />
        </button>
      ) : <span />}
      <span className="label">
        <span className="lvl-inline">{lvl(n.level)}</span>
        <span className="code">{n.code}</span>
        {n.name ? <span className="nm">{n.name}</span> : null}
        {summary ? <span className="more">{summary}</span> : null}
      </span>
      <span className="lvl">{lvl(n.level)}</span>
      <StatusBadge status={n.status} />
    </div>
  );
}

/* the simulators' four settings; the API takes any number from 0 to 2 */
const IRREGULARITY = [[0, 'Off'], [0.5, 'Low'], [1, 'Normal'], [2, 'High']];

/* ── apply ─────────────────────────────────────────────────────────────────────────────────── */
function ApplyPanel({ id, size, name, counts, isActive }) {
  const { plant, typeName, health, reloadHealth, go } = useConsole();
  const [seed, setSeed] = useState(() => (plant?.seed ?? 20261004));
  const [tf, setTf] = useState(() => health.data?.timeFactor ?? 1);
  const [irregularity, setIrregularity] = useState('');   /* '' until the running value is known: then it stays as it is */
  const [confirm, setConfirm] = useState(false);
  const [phase, setPhase] = useState({ s: 'idle' });
  useEffect(() => { sim.params().then(p => setIrregularity(x => (x === '' ? p.irregularity ?? '' : x))).catch(() => {}); }, []);

  const seedValid = seed === '' || /^\d{1,10}$/.test(String(seed));
  const tfNum = Number(tf);
  const tfValid = Number.isFinite(tfNum) && tfNum >= 0.1 && tfNum <= 600;

  async function apply() {
    setConfirm(false);
    setPhase({ s: 'applying' });
    try {
      const body = { type: id, size, timeFactor: tfNum };
      if (seed !== '') { body.seed = Number(seed); }
      if (irregularity !== '') { body.irregularity = irregularity; }
      const r = await sim.applyPlant(body);
      /* 202: the sim stops the engine and rebuilds the address space; wait until /health says so */
      const until = Date.now() + 30000;
      for (;;) {
        const h = await sim.health().catch(() => null);
        if (h?.plant && h.plant.type === r.type && h.plant.size === r.size && Number(h.plant.seed) === Number(r.seed)) { break; }
        if (Date.now() > until) { throw new Error('The simulator accepted the plant but has not reported it running after 30 s.'); }
        await new Promise(res => setTimeout(res, 500));
      }
      reloadHealth();
      setPhase({ s: 'done', seed: r.seed });
    } catch (e) {
      setPhase({ s: 'error', msg: describeError(e) });
    }
  }

  return (
    <section className="card card-pad stack" aria-label="Apply plant">
      <div>
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 500 }}>Run this plant</h2>
        <div className="faint" style={{ fontSize: 12, marginTop: 4 }}>
          {isActive ? 'This is the active plant. Applying again restarts it with the seed and time factor below.' : plant ? 'Replaces ' + typeName(plant.type) + ' (size ' + plant.size + ').' : 'Starts the simulator on this plant.'}
        </div>
      </div>
      <div className="row" style={{ alignItems: 'flex-start', gap: 16 }}>
        <div className="field" style={{ flex: '1 1 140px' }}>
          <label htmlFor="seed">Seed</label>
          <input id="seed" className="input mono" inputMode="numeric" value={seed} placeholder="random" onChange={e => setSeed(e.target.value.trim())} aria-invalid={!seedValid} />
        </div>
        <div className="field" style={{ flex: '1 1 100px' }}>
          <label htmlFor="tf">Time factor</label>
          <input id="tf" className="input num" type="number" min="0.1" max="600" step="any" value={tf} onChange={e => setTf(e.target.value)} aria-invalid={!tfValid} />
        </div>
        <div className="field" style={{ flex: '1 1 140px' }}>
          <label htmlFor="irregularity">Irregularity</label>
          <select id="irregularity" className="select" value={String(irregularity)} title="Uneven cycles, short waits and late samples, as on a real line. Off keeps exact time."
                  onChange={e => setIrregularity(Number(e.target.value))}>
            {IRREGULARITY.some(([v]) => v === irregularity) ? null : <option value={String(irregularity)}>{irregularity === '' ? 'As it is' : '×' + irregularity}</option>}
            {IRREGULARITY.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        </div>
      </div>
      {!seedValid ? <span style={{ color: 'var(--bad)', fontSize: 12 }}>Seed is a whole number (or empty for random).</span> : null}
      {!tfValid ? <span style={{ color: 'var(--bad)', fontSize: 12 }}>Time factor is between 0.1 and 600.</span> : null}
      <button type="button" className="btn primary" onClick={() => setConfirm(true)} disabled={!seedValid || !tfValid || phase.s === 'applying'}>
        {phase.s === 'applying' ? 'Applying…' : 'Apply ' + name + ' · ' + size}
      </button>
      {phase.s === 'error' ? <Banner kind="error">{phase.msg}</Banner> : null}
      {phase.s === 'done' ? (
        <div className="stack" style={{ gap: 8 }}>
          <Banner kind="ok"><span><b>{name} (size {size}, seed {phase.seed}) is running.</b> Re-point the gateway subscriptions with these tag lists.</span></Banner>
          <TagExport counts={counts} />
          <button type="button" className="btn" onClick={() => go('#floor')}>Open the Floor</button>
        </div>
      ) : null}

      {confirm ? (
        <Dialog title={'Apply ' + name + ' (size ' + size + ')?'} onCancel={() => setConfirm(false)}
                footer={<><button type="button" className="btn text" data-autofocus onClick={() => setConfirm(false)}>Cancel</button>
                  <button type="button" className="btn primary" onClick={apply}>Apply plant</button></>}>
          <div className="callout"><Icon name="warning" /><span>Gateway subscriptions must be re-pointed after a plant swap.</span></div>
          <ul>
            <li>{plant ? 'Stops ' + typeName(plant.type) + ' (size ' + plant.size + ') and rebuilds' : 'Builds'} the OPC UA address space for {int(counts.machines)} machines and {int(counts.tags)} tags.</li>
            <li>Node ids follow the new plant's codes. Subscriptions A ({int(counts.subscriptionA)} tags) and B ({int(counts.subscriptionB)} tags) need the new tag lists, which you can export here once it runs.</li>
            <li>Seed {seed === '' ? 'random' : <span className="mono">{seed}</span>}, time factor ×{tfNum}. Nothing is written to Fuuz.</li>
          </ul>
        </Dialog>
      ) : null}
    </section>
  );
}

/* ── machines ──────────────────────────────────────────────────────────────────────────────── */
function MachinesTable({ machines }) {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const rows = needle ? machines.filter(m => [m.code, m.name, m.archetypeName, m.mode, ...m.failureModes.map(f => f.name)].join(' ').toLowerCase().includes(needle)) : machines;
  return (
    <section className="card" aria-label="Machines">
      <div className="card-head">
        <h2>Machines</h2>
        <span className="hint num">{int(machines.length)} WorkUnits · {int(machines.reduce((a, m) => a + m.failureModes.length, 0))} failure modes</span>
        {machines.length > 8 ? (
          <div className="right">
            <input className="input" type="search" placeholder="Filter machines" aria-label="Filter machines" value={q} onChange={e => setQ(e.target.value)} style={{ minHeight: 32, width: 200 }} />
          </div>
        ) : null}
      </div>
      <div className="table-wrap" style={{ padding: '8px 8px 8px' }}>
        <table className="dense">
          <thead><tr><th>WorkUnit</th><th>Archetype</th><th>Mode</th><th>Process</th><th>Modules</th><th>Failure modes</th></tr></thead>
          <tbody>
            {rows.map(m => (
              <tr key={m.code}>
                <td style={{ whiteSpace: 'nowrap' }}><span className="mono" style={{ fontWeight: 500 }}>{m.code}</span><div className="faint">{m.name}</div></td>
                <td>{m.archetypeName}<div className="faint mono" style={{ fontSize: 11 }}>{m.archetype}</div></td>
                <td><ModeBadge mode={m.mode} /></td>
                <td className="muted">{processLabel(m.process?.type)}</td>
                <td className="mono muted" style={{ fontSize: 11.5 }}>{m.modules.length ? m.modules.map(x => x.code).join(', ') : '–'}</td>
                <td><div className="fm-list">{m.failureModes.length ? m.failureModes.map(f => <span key={f.id + f.moduleCode} className="fm" title={(f.moduleCode || m.code) + ' · ' + (f.category || '')}>{f.name}</span>) : <span className="faint">none</span>}</div></td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length ? <div className="empty">No machine matches “{q}”.</div> : null}
      </div>
    </section>
  );
}
const processLabel = t => ({ continuousStrip: 'Strip', cyclic: 'Cyclic', batch: 'Batch', continuousFlow: 'Flow' }[t] || t || '–');
