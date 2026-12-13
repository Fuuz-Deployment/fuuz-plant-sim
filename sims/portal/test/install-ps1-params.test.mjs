// install.ps1: PowerShell variable names ignore case, so a local `$list = @(...)` IS the [switch]$List parameter, and
// assigning it anything but a bool throws ("Cannot convert value System.Object[] to type SwitchParameter"). v0.3.12
// shipped that in the marketplace loop: Windows saw 1 of 25 simulators. A switch parameter must never be assigned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../../install/install.ps1', import.meta.url), 'utf8');

test('install.ps1 never assigns to one of its [switch] parameters (variable names ignore case)', () => {
  const start = src.indexOf('param(');
  const head = src.slice(start, src.indexOf('\n)', start));
  const switches = [...head.matchAll(/\[switch\]\s*\$(\w+)/g)].map(m => m[1]);
  assert.ok(switches.includes('List') && switches.length > 10, `found the switches: ${switches}`);
  const bad = [];
  src.split('\n').forEach((line, i) => {
    const code = line.replace(/#.*$/, '');
    for (const s of switches) {
      const re = new RegExp(`\\$${s}\\s*[+-]?=(?!=)|foreach\\s*\\(\\s*\\$${s}\\s+in\\b`, 'i');
      if (re.test(code)) bad.push(`line ${i + 1}: ${line.trim()}`);
    }
  });
  assert.deepEqual(bad, [], 'assigns a switch parameter:\n' + bad.join('\n'));
});
