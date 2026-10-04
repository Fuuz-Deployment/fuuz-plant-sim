/*
 * synth.mjs — a synthetic plant of any size for performance tests. Writes a PLANT_ROOT (profiles/,
 * profiles/_archetypes/, hierarchy/bindings/) that resolves through contracts/lib/resolve.mjs like a
 * real one. Each machine is a strip line with two modules; signals mix every behaviour type so the
 * tick loop sees a realistic blend (follow, thermal, walk, perCycle, counter, expr, setpoint, integrate).
 */
import fs from 'node:fs';
import path from 'node:path';

const sig = (name, behavior, extra = {}) => ({ name, dataType: 'Double', unit: 'u', lo: 0, hi: 200, class: 'PROCESS', decimals: 2, deadband: 0.2, ...extra, behavior });

function machineArchetype() {
  const signals = [
    sig('LineSpeed', { type: 'follow', target: 'speed', lagSec: 4, noise: { sigma: 0.2 } }, { unit: 'm/min', push: '5m', deadband: 0.5 }),
    sig('MainMotorCurrent', { type: 'follow', target: 'running * (40 + 1.2 * speed * uow.thicknessMm / 0.5)', lagSec: 2, noise: { sigmaPct: 0.5 } }, { unit: 'A', hi: 250, deadband: 1 }),
    sig('MainMotorTemp', { type: 'thermal', ambient: 'ambient', rise: 35, load: 'running * speedPct', tauSec: 1200, noise: { sigma: 0.1 } }, { unit: 'degC', sampleMs: 5000 }),
    sig('HydPressure', { type: 'follow', target: 'running ? 180 : 150', lagSec: 3, noise: { sigma: 0.8, pink: true } }, { unit: 'bar', hi: 250, deadband: 1 }),
    sig('EntryTension', { type: 'follow', target: 'running * 12 * speedPct', lagSec: 1, noise: { sigma: 0.15 } }, { unit: 'kN', hi: 40 }),
    sig('CoilOD', { type: 'integrate', start: 1500, rate: '-running * speed / 60 * 0.02', resetOn: 'uowStart', min: 508, max: 1800 }, { unit: 'mm', hi: 2000, deadband: 2 }),
    sig('LubeFlow', { type: 'follow', target: 'running * 8', lagSec: 10, noise: { sigma: 0.15 } }, { unit: 'L/min', hi: 20, deadband: 0.1 }),
    sig('CabinetTemp', { type: 'walk', lo: 25, hi: 40, step: 0.05, revert: 0.01 }, { unit: 'degC', sampleMs: 10000 }),
    sig('SpeedSetpoint', { type: 'setpoint', value: 60, changePerHour: 0.5, range: { min: 40, max: 70 }, step: 5 }, { unit: 'm/min', class: 'SETPOINT' }),
    { name: 'Running', dataType: 'Boolean', class: 'STATE', behavior: { type: 'expr', expr: 'running' } },
    { name: 'CoilId', dataType: 'String', class: 'STRING', behavior: { type: 'expr', expr: 'uow.id' } },
    { name: 'Strokes', dataType: 'UInt32', unit: 'pcs', lo: 0, hi: 1e9, class: 'COUNTER', behavior: { type: 'counter', on: 'piece' } }
  ];
  return {
    id: 'synthMachine', kind: 'machine', name: 'Synthetic strip line', params: { nominalMpm: 60 }, signals,
    failureModes: [{
      id: 'pumpWear', name: 'Pump wear', category: 'hydraulic', mtbfHours: 400, onsetToPHours: { min: 12, max: 48 }, pfHours: { min: 24, max: 96 },
      effects: [{ signal: 'HydPressure', mode: 'mul', shape: 'exp', magnitude: -0.3 }, { signal: 'MainMotorTemp', mode: 'add', shape: 'linear', magnitude: 10 }],
      atFailure: { reason: 'BREAKDOWN', durationMin: { min: 60, max: 120 } }
    }]
  };
}
function moduleArchetype() {
  const signals = [];
  for (let k = 1; k <= 4; k++) { signals.push(sig('StandTorque' + k, { type: 'follow', target: 'running * (35 + 60 * uow.thicknessMm * speedPct)', lagSec: 1, noise: { sigma: 0.8 } }, { unit: '%', hi: 150, deadband: 0.5 })); }
  signals.push(sig('GearboxTemp', { type: 'thermal', ambient: 'ambient', rise: 28, load: 'running * speedPct', tauSec: 1800, noise: { sigma: 0.1 } }, { unit: 'degC', sampleMs: 5000 }));
  signals.push(sig('GearboxVibration', { type: 'follow', target: 'running * (0.8 + 1.1 * speedPct ^ 2)', lagSec: 2, noise: { sigma: 0.06, pink: true } }, { unit: 'mm/s', hi: 20, deadband: 0.05 }));
  signals.push(sig('BearingTemp', { type: 'thermal', rise: 20, load: 'running * speedPct', tauSec: 900, noise: { sigma: 0.1 } }, { unit: 'degC', sampleMs: 5000 }));
  signals.push(sig('CutLength', { type: 'perCycle', on: 'piece', value: 'cutLength * 1000', noise: { sigma: 0.4 } }, { unit: 'mm', hi: 15000 }));
  signals.push(sig('CutError', { type: 'perCycle', on: 'piece', value: '0', noise: { sigma: 0.35 } }, { unit: 'mm', lo: -10, hi: 10 }));
  signals.push({ name: 'BladeCuts', dataType: 'UInt32', unit: 'cuts', lo: 0, hi: 1e6, class: 'COUNTER', behavior: { type: 'counter', on: 'piece', resetOn: 'repair:bladeWear' } });
  return {
    id: 'synthModule', kind: 'module', name: 'Synthetic module', signals,
    failureModes: [
      { id: 'bearingWear', name: 'Bearing wear', category: 'bearing', mtbfHours: 1500, onsetToPHours: { min: 48, max: 96 }, pfHours: { min: 48, max: 120 },
        effects: [{ signal: 'GearboxVibration', mode: 'add', shape: 'exp', magnitude: 6 }, { signal: 'BearingTemp', mode: 'add', shape: 'exp', magnitude: 15 }],
        atFailure: { reason: 'BREAKDOWN', durationMin: { min: 120, max: 240 } } },
      { id: 'bladeWear', name: 'Blade wear', category: 'tooling', usageDriven: { signal: 'BladeCuts', pAt: 60000, fAt: 90000 },
        effects: [{ signal: 'CutError', mode: 'add', shape: 'exp', magnitude: 3 }], atFailure: { reason: 'TOOLING', durationMin: { min: 20, max: 40 } }, repair: { resetsSignals: ['BladeCuts'], event: 'toolChange' } }
    ]
  };
}

/* machines → about (12 + 2×11 + 18) = 52 tags each */
export function writeSynthPlant(root, machines) {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'profiles', '_archetypes'), { recursive: true });
  fs.mkdirSync(path.join(root, 'profiles', 'synth'), { recursive: true });
  fs.mkdirSync(path.join(root, 'hierarchy', 'bindings'), { recursive: true });
  fs.writeFileSync(path.join(root, 'profiles', '_archetypes', 'synthMachine.json'), JSON.stringify(machineArchetype(), null, 1));
  fs.writeFileSync(path.join(root, 'profiles', '_archetypes', 'synthModule.json'), JSON.stringify(moduleArchetype(), null, 1));
  const lines = [];
  const nodes = { AREA: { code: 'AREA-SYN', status: 'proposed' } };
  const perLine = 3;
  for (let l = 0; l * perLine < machines; l++) {
    const lk = 'LINE-' + l;
    nodes[lk] = { code: 'LINE-SYN' + l, status: 'proposed' };
    const children = [];
    for (let k = 0; k < perLine && l * perLine + k < machines; k++) {
      const n = l * perLine + k;
      const mk = 'M' + n;
      nodes[mk] = { code: 'SYN' + String(n).padStart(3, '0'), status: 'proposed' };
      nodes[mk + '-A'] = { code: 'SYN' + String(n).padStart(3, '0') + '-A', status: 'proposed' };
      nodes[mk + '-B'] = { code: 'SYN' + String(n).padStart(3, '0') + '-B', status: 'proposed' };
      children.push({
        key: mk, level: 'WorkUnit', name: 'Synthetic ' + n,
        machine: {
          archetype: 'synthMachine', mode: 'autonomous',
          process: { type: 'continuousStrip', nominalSpeed: 60, threadSpeed: 10, accelSec: 20, pieceLengthM: { min: 2.4, max: 7.2 }, piecesPerCutLine: { min: 20, max: 200 }, uowWeightKg: { min: 2500, max: 6000 }, setupMin: { min: 8, max: 15 }, changeoverMin: { min: 20, max: 40 }, changeoverEveryUow: { min: 3, max: 6 }, bundlePieces: 25 },
          availability: { minorStopMtbfMin: 120, minorStopDurationMin: { min: 1, max: 6 }, minorStopReasons: ['JAM'], starvedProb: 0.05 },
          quality: { scrapRate: 0.01, startupScrapPieces: 2, characteristics: [{ name: 'profileHeight', target: 32, lsl: 31.5, usl: 32.5, sigma: 0.12, per: 'piece', sampleEvery: 25 }] }
        },
        children: [
          { key: mk + '-A', level: 'EquipmentModule', name: 'Module A', module: { archetype: 'synthModule' } },
          { key: mk + '-B', level: 'EquipmentModule', name: 'Module B', module: { archetype: 'synthModule' } }
        ]
      });
    }
    lines.push({ key: lk, level: 'ProductionLine', name: 'Line ' + l, children });
  }
  const profile = {
    id: 'synth', name: 'Synthetic', version: '1.0.0',
    unitOfWork: { kind: 'coil', label: 'Coil', idPrefix: 'C-', attributes: [{ name: 'thicknessMm', type: 'number' }, { name: 'widthMm', type: 'number' }, { name: 'weightKg', type: 'number' }] },
    materials: [{ code: 'M1', attributes: { thicknessMm: 0.48, widthMm: 1220 } }, { code: 'M2', attributes: { thicknessMm: 0.7, widthMm: 1000 } }],
    products: [{ code: 'P1', toolingCode: 'T1' }, { code: 'P2', toolingCode: 'T2' }],
    shifts: { timeZone: 'America/Detroit', starts: ['06:00', '14:00', '22:00'], plannedDownMinPerShift: 30 },
    ambient: { meanC: 21, dailySwingC: 6 },
    reasons: { COIL_CHANGE: 'Coil change', JAM: 'Jam', TOOLING: 'Tooling', BREAKDOWN: 'Breakdown', WAIT_COIL: 'Waiting for coil' },
    sizes: { S: { include: ['M0'] }, M: { include: '*' } },
    tree: [{ key: 'AREA', level: 'Area', name: 'Synthetic area', children: lines }]
  };
  fs.writeFileSync(path.join(root, 'profiles', 'synth', 'profile.json'), JSON.stringify(profile, null, 1));
  fs.writeFileSync(path.join(root, 'hierarchy', 'bindings', 'synth.json'), JSON.stringify({ plantType: 'synth', tenant: 'mesIsa95', snapshot: '../x.json', enterprise: { code: 'ENT-SYN', status: 'proposed' }, site: { code: 'SITE-SYN', status: 'proposed' }, nodes }, null, 1));
  return root;
}
