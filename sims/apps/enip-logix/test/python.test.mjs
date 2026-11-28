/*
 * pycomm3 (the strictest parser) and pylogix as independent clients, from the test venv
 * (sims/.venv-test, or SIMS_PYTHON). Skipped cleanly when Python or the packages are missing.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { start, findPython } from './lib.mjs';

const PY = findPython();
const has = mod => PY && spawnSync(PY, ['-c', `import ${mod}`], { stdio: 'ignore' }).status === 0;
const script = fileURLToPath(new URL('./py/logix_check.py', import.meta.url));
let ctx;

function run(client, slot = 0) {
  return new Promise((res, rej) => {
    const p = spawn(PY, [script, '127.0.0.1', String(ctx.port), String(slot), client]);
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('close', () => { try { res(JSON.parse(out)); } catch { rej(new Error(`${client}: no JSON\n${out}\n${err}`)); } });
  });
}
const ok = (r, k) => { assert.ok(r[k], `${k} missing`); assert.equal(r[k].ok, true, `${k}: ${r[k].error}`); return r[k].value; };
const fails = (r, k, re) => { assert.equal(r[k].ok, false, `${k} should fail`); if (re) { assert.match(r[k].error, re); } };

before(async () => { if (PY) { ctx = await start(); } });
after(async () => { if (ctx) { await ctx.stop(); } });

test('pycomm3: identity, tag list, UDT definitions, every type, fragmented arrays, writes, bits, clock', { skip: !has('pycomm3') && 'pycomm3 not installed (sims/.venv-test)' }, async () => {
  const r = await run('pycomm3');
  ok(r, 'open');
  const info = ok(r, 'info');
  assert.equal(info.product_name, '1756-L83E/B');
  assert.equal(info.product_code, 166);
  assert.deepEqual(info.revision, { major: 33, minor: 11 });
  assert.equal(info.keyswitch, 'REMOTE RUN');
  assert.equal(info.name, 'PKG_LINE_1');
  const names = ok(r, 'tag_names');
  for (const n of ['Line', 'Motor', 'Recipe', 'Trend_Buffer', 'Program:MainProgram.CycleCount', 'Program:Filler.FillWeight']) { assert.ok(names.includes(n), n); }
  assert.ok(!names.some(n => /^(Task|Map):|^__/.test(n)), 'system entries filtered by pycomm3');
  assert.deepEqual(ok(r, 'program_names'), ['Filler', 'MainProgram']);
  assert.ok(ok(r, 'udt_line').members.includes('OEE'));
  assert.equal(ok(r, 'udt_motor_type'), 'MOTOR:[8, 0, 0]');
  assert.equal(ok(r, 'read_real').type, 'REAL');
  assert.equal(ok(r, 'read_int').type, 'INT');
  assert.equal(ok(r, 'read_sint').type, 'SINT');
  assert.equal(ok(r, 'read_lint').type, 'LINT');
  assert.equal(ok(r, 'read_lreal').type, 'LREAL');
  assert.equal(ok(r, 'read_string').type, 'STRING');
  assert.equal(ok(r, 'read_member_bool').type, 'BOOL');
  assert.equal(typeof ok(r, 'read_udt').value.OEE, 'number');
  assert.equal(typeof ok(r, 'read_udt_array_elem').value.Name, 'string');
  ok(r, 'read_elem_member'); ok(r, 'read_program'); ok(r, 'read_multi');
  assert.equal(ok(r, 'read_big_array'), 500);
  ok(r, 'read_bool_array_elem');
  assert.equal(ok(r, 'write_real'), 275.5);
  assert.equal(ok(r, 'write_string'), 'PEPSI-1L');
  assert.equal(ok(r, 'write_sint'), 2);
  assert.equal(ok(r, 'write_dint_bit') & 4, 4);
  assert.equal(ok(r, 'write_bool_array_bit'), true);
  fails(r, 'write_readonly', /Permission|Privilege/i);
  fails(r, 'read_unknown');
  ok(r, 'plc_time');
  assert.equal(ctx.sim.get('Line_SpeedSP').value, 275.5, 'the write reached the core');
});

test('pylogix: device properties, reads, arrays, bits, writes, tag list with programs and UDTs, clock', { skip: !has('pylogix') && 'pylogix not installed (sims/.venv-test)' }, async () => {
  const r = await run('pylogix');
  const props = ok(r, 'device_properties');
  assert.equal(props.ProductName, '1756-L83E/B');
  assert.equal(props.Revision, '33.11');
  ok(r, 'read_real');
  assert.equal(typeof ok(r, 'read_string'), 'string');
  assert.equal(ok(r, 'read_array'), 500);
  ok(r, 'read_bool_array_elem'); ok(r, 'read_bit_of_word'); ok(r, 'read_program');
  assert.equal(ok(r, 'read_list').length, 3);
  assert.equal(ok(r, 'write_dint'), 12345);
  assert.equal(ok(r, 'write_bit_of_word') & 8, 8);
  const tags = ok(r, 'tag_list');
  for (const n of ['Line', 'Motor', 'Program:MainProgram.CycleCount', 'Program:Filler.FillWeight']) { assert.ok(tags.some(t => t === n || n.endsWith('.' + t)), n); }
  assert.ok(ok(r, 'udt_def').length >= 4);
  assert.deepEqual(ok(r, 'programs'), ['Program:Filler', 'Program:MainProgram']);
  ok(r, 'plc_time');
});

test('wrong slot: pycomm3 and pylogix both fail to reach a controller that is not in slot 3', { skip: !(has('pycomm3') && has('pylogix')) && 'pycomm3 / pylogix not installed' }, async () => {
  fails(await run('pycomm3-wrongslot', 3), 'wrong_slot');
  fails(await run('pylogix-wrongslot'), 'wrong_slot', /Forward open failed/i);
  const log = ctx.sim.log.since(0).map(e => e.summary);
  assert.ok(log.some(s => /slot 3 → 0x01\/0x0204/.test(s)));
});
