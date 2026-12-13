// install.sh runs under macOS's stock /bin/bash 3.2. There, a `case` inside $( ... ) must write its patterns as
// (pattern): bash 3.2 reads a bare pattern's ) as the end of the substitution. v0.3.12's --uninstall died on that on
// every Mac ("syntax error near unexpected token `newline'"); `bash -n` does not catch it, it fails only when run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../../install/install.sh', import.meta.url), 'utf8');

/* is the text at `at` inside a $( ... )? Reads the line up to there. Quotes inside $( ) start afresh, as in bash, so
   each $( remembers the quote it was opened in and gives it back at its ) */
function insideSubstitution(line, at) {
  const stack = []; let q = null;
  for (let i = 0; i < at; i++) {
    const c = line[i];
    if (q === "'") { if (c === "'") { q = null; } continue; }
    if (c === '\\') { i++; continue; }
    if (c === '$' && line[i + 1] === '(') { stack.push({ t: '$(', q }); q = null; i++; continue; }
    if (q === '"') { if (c === '"') { q = null; } continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '(') { stack.push({ t: '(', q }); continue; }
    if (c === ')') { const top = stack.pop(); q = top ? top.q : null; }
  }
  return stack.some(x => x.t === '$(');
}

test('install.sh: every case inside $( ) writes its patterns as (pattern) (macOS bash 3.2)', () => {
  const bad = [];
  src.split('\n').forEach((line, i) => {
    if (/^\s*#/.test(line)) { return; }
    for (const m of line.matchAll(/\bcase\b.*?\bin\b(.*?)\besac\b/g)) {
      if (!insideSubstitution(line, m.index)) { continue; }
      const arms = m[1].split(';;').map(a => a.trim()).filter(Boolean);
      if (arms.some(a => !a.startsWith('('))) { bad.push(`line ${i + 1}: ${line.trim()}`); }
    }
  });
  assert.deepEqual(bad, [], 'a case inside $( ) with a bare pattern:\n' + bad.join('\n'));
});
