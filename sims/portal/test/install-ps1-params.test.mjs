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

// `$x = if (...) { @(...) } else { ... }` unrolls the branch's array: one item comes back as a plain string, so
// `$x[0]` is its first letter. Up to v0.3.13 that hit $Targets: every single-simulator Windows install asked for
// c.compose.yml instead of coil-line's. An if/switch/foreach whose branches make arrays must be wrapped: @(if ...).
test('install.ps1 wraps an if/switch/foreach that yields an array in @( ) before assigning it', () => {
  const bad = [];
  src.split('\n').forEach((line, i) => {
    const code = line.replace(/#.*$/, '');
    if (/^\s*\$\w+\s*=\s*(if|switch|foreach)\b/i.test(code) && /\{\s*@\(/.test(code)) { bad.push(`line ${i + 1}: ${line.trim()}`); }
  });
  assert.deepEqual(bad, [], 'an unwrapped array from a statement:\n' + bad.join('\n'));
});

// powershell -Command exits 0 whatever the script's $LASTEXITCODE, so a .cmd launcher's `if errorlevel 1 pause` never
// ran and the window closed on an error before it could be read. Each launcher ends its command with exit $LASTEXITCODE.
test('the .cmd launchers pass install.ps1\'s exit code on, so a failure stays on screen', () => {
  const build = fs.readFileSync(new URL('../../install/build.mjs', import.meta.url), 'utf8');
  const lines = build.split('\n').filter(l => l.includes('powershell.exe') && l.includes('-Command'));
  assert.ok(lines.length >= 3, `found ${lines.length} launcher lines`);
  for (const l of lines) { assert.match(l, /; exit \$LASTEXITCODE"`/, l.trim()); }
});

// a browser page that can't open (over SSH, as a service) failed a finished install (exit 1, the .cmd window paused):
// every page opens through Open-Url, which says where it is instead
test('install.ps1 opens browser pages only through Open-Url', () => {
  const bad = src.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => /Start-Process\s+\$\S*Url\b/i.test(l.replace(/#.*$/, '')) && !/function Open-Url|try \{ Start-Process \$u/.test(l));
  assert.deepEqual(bad.map(([n, l]) => `line ${n}: ${l.trim()}`), []);
});
