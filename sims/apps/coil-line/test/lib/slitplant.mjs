/* A one-slitter plant root (MES-driven, process.slitting) for the slit-run OPC UA test. */
import fs from 'node:fs';
import path from 'node:path';

export function writeSlitPlant(root) {
  fs.rmSync(root, { recursive: true, force: true });
  for (const d of ['profiles/_archetypes', 'profiles/slit', 'hierarchy/bindings']) { fs.mkdirSync(path.join(root, d), { recursive: true }); }
  const arch = {
    id: 'testSlitter', kind: 'machine', name: 'Test slitter',
    signals: [
      { name: 'LineSpeed', dataType: 'Double', unit: 'm/min', lo: 0, hi: 400, class: 'PROCESS', decimals: 1, behavior: { type: 'follow', target: 'speed', lagSec: 3 } },
      { name: 'Strands', dataType: 'Int32', class: 'STATE', behavior: { type: 'expr', expr: 'uow.mults' } },
      { name: 'MasterLeftKg', dataType: 'Double', unit: 'kg', lo: 0, hi: 30000, class: 'PROCESS', decimals: 1, behavior: { type: 'expr', expr: 'uow.weightKg' } }
    ]
  };
  const profile = {
    id: 'slit', name: 'Slit test', version: '1.0.0',
    unitOfWork: { kind: 'coil', label: 'Coil', idPrefix: 'C-', attributes: [{ name: 'thicknessMm', type: 'number' }, { name: 'widthMm', type: 'number' }] },
    materials: [{ code: 'MASTER-1250', attributes: { thicknessMm: 0.8, widthMm: 1250 } }],
    reasonRoles: { WAIT_JOB: 'WAIT-PATTERN' },
    sizes: { S: { include: '*' }, M: { include: '*' } },
    tree: [{ key: 'AREA', level: 'Area', name: 'Area', children: [{ key: 'LINE-SL', level: 'ProductionLine', name: 'Slitting', children: [{
      key: 'SL01', level: 'WorkUnit', name: 'Slitter 1',
      machine: {
        archetype: 'testSlitter', mode: 'mesDriven', plc: { commands: true, countBatchPieces: 50 },
        process: { type: 'continuousStrip', nominalSpeed: 250, threadSpeed: 20, accelSec: 10, uowWeightKg: { min: 9000, max: 9000 }, setupMin: { min: 5, max: 5 },
          slitting: { maxKnives: 12, minEdgeTrimMm: 8, dropLengthM: { min: 400, max: 400 }, lanesPerRun: { min: 2, max: 3 } } }
      }
    }] }] }]
  };
  const binding = { plantType: 'slit', tenant: 'mesIsa95', snapshot: '../x.json', enterprise: { code: 'ENT-T', status: 'proposed' }, site: { code: 'SITE-T', status: 'proposed' },
    nodes: { AREA: { code: 'AREA-T', status: 'proposed' }, 'LINE-SL': { code: 'LINE-SL', status: 'proposed' }, SL01: { code: 'SL01', status: 'proposed' } } };
  fs.writeFileSync(path.join(root, 'profiles/_archetypes/testSlitter.json'), JSON.stringify(arch, null, 1));
  fs.writeFileSync(path.join(root, 'profiles/slit/profile.json'), JSON.stringify(profile, null, 1));
  fs.writeFileSync(path.join(root, 'hierarchy/bindings/slit.json'), JSON.stringify(binding, null, 1));
  return root;
}
