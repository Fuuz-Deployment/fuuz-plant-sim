#!/usr/bin/env node
/* Unit tests for contracts/lib/expr.mjs. node contracts/test/expr.test.mjs */
import { compile, parse, identifiers } from '../lib/expr.mjs';

let failures = 0;
const eq = (got, want, msg) => {
  const ok = Object.is(got, want) || (typeof got === 'number' && typeof want === 'number' && Math.abs(got - want) < 1e-9);
  console.log((ok ? 'ok   ' : 'FAIL ') + msg + (ok ? '' : '  got ' + got + ' want ' + want));
  if (!ok) { failures++; }
};
const throws = (fn, msg) => { try { fn(); console.log('FAIL ' + msg); failures++; } catch { console.log('ok   ' + msg); } };

const rng = { rand: () => 0.5, gauss: () => 0 };
const ctx = { speed: 120, running: 1, state: 'Running', uow: { thicknessMm: 0.48, widthMm: 1220 }, param: { k: 2 }, ambient: 22 };
const ev = (s, c = ctx) => compile(s, rng)(c);

eq(ev('1 + 2 * 3'), 7, 'precedence');
eq(ev('(1 + 2) * 3'), 9, 'parentheses');
eq(ev('2 ^ 3 ^ 2'), 512, 'power is right associative');
eq(ev('-2 ^ 2'), -4, 'unary minus binds looser than power');
eq(ev('speed * param.k'), 240, 'dotted context paths');
eq(ev('uow.thicknessMm * 1000'), 480, 'unit of work attributes');
eq(ev("state == 'Running' ? speed : 0"), 120, 'string equality + ternary');
eq(ev("state != 'Running'"), 0, 'string inequality');
eq(ev('running and speed > 100'), 1, 'word logic operators');
eq(ev('not running || false'), 0, 'not / or');
eq(ev('clamp(speed / 100, 0, 1)'), 1, 'clamp');
eq(ev('lerp(10, 20, 0.25)'), 12.5, 'lerp');
eq(ev('missing.value + 1'), 1, 'unknown identifier is 0 in arithmetic');
eq(ev('rand()'), 0.5, 'rand comes from the injected seeded rng');
eq(ev('1.5e2'), 150, 'scientific notation');
eq(ev('true + true'), 2, 'booleans are 1/0');
throws(() => parse('speed +'), 'trailing operator rejected');
throws(() => parse('foo(1)'), 'unknown function rejected');
for (const src of ['constructor(1)', 'toString()', 'hasOwnProperty(1)', '1 constructor 2']) { throws(() => parse(src), 'inherited Object method rejected: ' + src); }
throws(() => parse('a = 1'), 'assignment rejected');
throws(() => compile('rand()')({}), 'rand without a seeded rng refuses to run');
eq(ev('constructor.name + 0'), 0, 'prototype properties are not reachable');
eq(ev('__proto__.polluted + 0', {}), 0, '__proto__ is not reachable');
eq([...identifiers(parse('speed * uow.widthMm + clamp(sig.Torque, 0, param.max)'))].sort().join(','),
  'param.max,sig.Torque,speed,uow.widthMm', 'identifiers() lists every context path');

console.log(failures ? '\n' + failures + ' FAILED' : '\nall checks passed');
process.exit(failures ? 1 : 0);
