/*
 * fixture.mjs — the tag list the mock plant serves, from resolvePlant() on contracts/fixtures.
 * No node-opcua import here, so the pure unit tests stay fast.
 *
 * RF01 comes from the fixture binding; RF02 is the same profile re-bound to the RF02 codes so
 * per-WorkUnit behaviour is exercised. `synthetic` adds N analog tags (same shape as resolver tags)
 * for the ingest benchmark.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog, resolvePlant } from '../../contracts/lib/resolve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, '..', '..', 'contracts', 'fixtures');

export function fixtureTags({ synthetic = 0 } = {}) {
  const cat = loadCatalog(FIX);
  const profile = cat.profiles.get('example');
  const b1 = cat.bindings.get('example');
  const rf01 = resolvePlant({ profile, archetypes: cat.archetypes, binding: b1, size: 'M' });
  const b2 = structuredClone(b1);
  b2.nodes['WC-RF01'] = { code: 'WC-RF02', status: 'existing' };
  b2.nodes.RF01 = { code: 'RF02', status: 'existing' };
  b2.nodes['RF01-STANDS'] = { code: 'RF02-STANDS', status: 'proposed' };
  b2.nodes['RF01-SHEAR'] = { code: 'RF02-SHEAR', status: 'proposed' };
  const rf02 = resolvePlant({ profile, archetypes: cat.archetypes, binding: b2, size: 'M' });
  const tags = [...rf01.tags, ...rf02.tags];
  const base = rf01.tags.find(t => t.signal === 'LineSpeed');
  for (let i = 0; i < synthetic; i++) {
    const wu = i % 2 ? 'RF02' : 'RF01';
    const mod = `${wu}-SYN${String(Math.floor(i / 100)).padStart(2, '0')}`;
    const sig = 'Sig' + String(i).padStart(4, '0');
    const p = `ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-${wu}/${wu}/${mod}/${sig}`;
    tags.push({ ...base, path: p, nodeId: 'ns=1;s=' + p, workunit: wu, module: mod, signal: sig, deadband: 0, push: 'none' });
  }
  return tags;
}
