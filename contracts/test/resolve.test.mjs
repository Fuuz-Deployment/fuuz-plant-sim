#!/usr/bin/env node
/*
 * Resolver + validator tests against contracts/fixtures (one MES-driven roll former bound to the
 * real RF01). Negative cases mutate a copy of the fixture in a temp dir and assert the validator
 * names the problem.  node contracts/test/resolve.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog, resolvePlant } from '../lib/resolve.mjs';
import { validateAll } from '../validate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, '..', 'fixtures');
let failures = 0;
const check = (cond, msg, extra = '') => { console.log((cond ? 'ok   ' : 'FAIL ') + msg + (cond ? '' : '  ' + extra)); if (!cond) { failures++; } };

/* 1. the fixture validates */
const rep = validateAll({ root: FIX });
check(rep.errors.length === 0, 'fixture validates', rep.errors.join('\n  '));

/* 2. resolved shape */
const cat = loadCatalog(FIX);
const plant = resolvePlant({ profile: cat.profiles.get('example'), archetypes: cat.archetypes, binding: cat.bindings.get('example'), size: 'M' });
const rf01 = plant.machines.find(m => m.code === 'RF01');
check(!!rf01, 'RF01 resolved as a machine');
check(rf01.path === 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01', 'machine path is the app hierarchy', rf01.path);
check(rf01.areaCode === 'AREA-ROLLFORM' && rf01.lineCode === 'LINE-RF', 'area/line codes carried onto the machine');
check(rf01.mode === 'mesDriven' && rf01.plc.commands === true, 'mesDriven machine accepts commands');
check(rf01.modules.map(m => m.code).join(',') === 'RF01-STANDS,RF01-SHEAR', 'modules in tree order');
const tag = plant.tags.find(t => t.signal === 'GearboxVibration');
check(tag.path === 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/RF01-STANDS/GearboxVibration', 'module tag path', tag.path);
check(tag.nodeId === 'ns=1;s=' + tag.path, 'nodeId is ns=1;s=<path>');
check(tag.workunit === 'RF01' && tag.module === 'RF01-STANDS' && tag.line === 'LINE-RF', 'tag hierarchy columns');
check(plant.tags.some(t => t.path.endsWith('RF01/PLC/Facts/Ring') && t.subscription === 'B'), 'fact ring is on subscription B');
check(plant.tags.some(t => t.path.endsWith('RF01/PLC/Cmd/Request') && t.writable), 'command request node is writable');
check(plant.tags.some(t => t.path.endsWith('RF01/Status/State') && t.class === 'ENUM'), 'standard Status/State present');
check(plant.machines[0].failureModes.map(f => f.id).sort().join(',') === 'bladeWear,gearboxBearingWear,lubePumpWear', 'failure modes flattened from machine + modules');
check(plant.counts.proposed === 2, 'two proposed nodes (the modules)');
check(new Set(plant.tags.map(t => t.path)).size === plant.tags.length, 'tag paths unique');
const unbound = resolvePlant({ profile: cat.profiles.get('example'), archetypes: cat.archetypes, size: 'S' });
check(unbound.nodes.every(n => n.status === 'unbound'), 'preview without a binding resolves with status unbound');

/* 3. negative cases — each mutation must produce a named error */
const mutate = (label, fn, expect) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plant-sim-contract-'));
  fs.cpSync(FIX, tmp, { recursive: true });
  const rd = f => JSON.parse(fs.readFileSync(path.join(tmp, f), 'utf8'));
  const wr = (f, o) => fs.writeFileSync(path.join(tmp, f), JSON.stringify(o));
  fn(rd, wr);
  const r = validateAll({ root: tmp });
  fs.rmSync(tmp, { recursive: true, force: true });
  const hit = r.errors.some(e => expect.test(e));
  check(hit, 'rejects: ' + label, r.errors.join(' | ') || '(no errors)');
};
const B = 'hierarchy/bindings/example.json', P = 'profiles/example/profile.json', A = 'profiles/_archetypes/formingStands.json';
mutate('existing code at the wrong level', (rd, wr) => { const b = rd(B); b.nodes['WC-RF01'].code = 'LINE-CTL'; wr(B, b); }, /LINE-CTL is ProductionLine in the app/);
mutate('existing code under the wrong parent', (rd, wr) => { const b = rd(B); b.nodes.RF01.code = 'RF02'; wr(B, b); }, /sits under WC-RF02 in the app/);
mutate('proposed code that already exists', (rd, wr) => { const b = rd(B); b.nodes['RF01-SHEAR'].code = 'RF01-DECOILER'; wr(B, b); }, /marked proposed but already exists/);
mutate('unbound node', (rd, wr) => { const b = rd(B); delete b.nodes['RF01-SHEAR']; wr(B, b); }, /RF01-SHEAR is not bound/);
mutate('expression reading an unknown signal', (rd, wr) => { const a = rd(A); a.signals[0].behavior.target = 'sig.NoSuch * 2'; wr(A, a); }, /sig\.NoSuch is not a signal/);
mutate('expression reading an unknown root', (rd, wr) => { const a = rd(A); a.signals[0].behavior.target = 'process.exit'; wr(A, a); }, /unknown name 'process.exit'/);
mutate('failure-mode effect on a missing signal', (rd, wr) => { const a = rd(A); a.failureModes[0].effects[0].signal = 'Ghost'; wr(A, a); }, /effect on unknown signal Ghost/);
mutate('module archetype used as a machine', (rd, wr) => { const p = rd(P); p.tree[0].children[0].children[0].children[0].machine.archetype = 'formingStands'; wr(P, p); }, /is a module, not a machine/);
mutate('schema violation (bad signal name)', (rd, wr) => { const a = rd(A); a.signals[0].name = 'lower_case'; wr(A, a); }, /schema .*pattern/);
mutate('unknown uow attribute', (rd, wr) => { const a = rd(A); a.signals[0].behavior.target = 'uow.colour * 2'; wr(A, a); }, /uow\.colour is not a unitOfWork attribute/);
mutate('unknown sensor effect type', (rd, wr) => { const a = rd(A); a.signals[0].sensor = [{ type: 'WOBBLE' }]; wr(A, a); }, /schema .*sensor/);
mutate('sensor effect on a Boolean signal', (rd, wr) => { const a = rd(A); Object.assign(a.signals[0], { dataType: 'Boolean', class: 'STATE', sensor: [{ type: 'QUANTIZE', step: 1 }] }); wr(A, a); }, /sensor effects \(QUANTIZE\) need a numeric signal/);
{
  /* a numeric signal may carry the instrument model */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plant-sim-contract-'));
  fs.cpSync(FIX, tmp, { recursive: true });
  const a = JSON.parse(fs.readFileSync(path.join(tmp, A), 'utf8'));
  const dbl = a.signals.find(x => x.dataType === 'Double');
  dbl.sensor = [{ type: 'NOISE', sigmaPct: 0.5 }, { type: 'QUANTIZE', step: 0.01 }, { type: 'DEADBAND', pct: 0.2 }];
  fs.writeFileSync(path.join(tmp, A), JSON.stringify(a));
  const r = validateAll({ root: tmp });
  fs.rmSync(tmp, { recursive: true, force: true });
  check(r.errors.length === 0, 'accepts: signal.sensor on a Double signal', r.errors.join(' | '));
}

console.log(failures ? '\n' + failures + ' FAILED' : '\nall checks passed');
process.exit(failures ? 1 : 0);
