/* Print a simulated day, hour by hour: node scripts/day.mjs [preset] [hours]. A quick look at the building physics (no ports needed beyond random local ones). */
import { startApp } from '../test/lib.mjs';
const preset = process.argv[2] || 'acme-columbus-b1-july';
const hours = +(process.argv[3] || 30);
const app = await startApp({ preset, opcua: false });
const m = app.sim.model;
m.quiet = true;
const f = x => (Number.isFinite(x) ? x.toFixed(1) : String(x));
for (let h = 0; h <= hours; h++) {
  const d = m.clock();
  const a1 = m.ahu[1], a2 = m.ahu[2];
  console.log(d.toISOString().slice(5, 16), 'mode', m.bld.mode, 'OAT', f(m.wx.oat), 'sol', f(m.wx.solar),
    '| A1', a1.mode, a1.fanState, 'sat', f(a1.sat), 'mat', f(a1.mat), 'oa', f(a1.oa), 'cv', f(a1.cool), 'hv', f(a1.heat), 'cfm', f(a1.cfm),
    '| A2 sat', f(a2.sat), 'cv', f(a2.cool), 'cfm', f(a2.cfm),
    '| Z', m.zones.map(z => f(z.T)).join(' '),
    '| CH', m.ch.state, f(m.ch.chws), f(m.ch.tons), 'BLR', m.blr.state, f(m.blr.hws), '| kW', f(m.em.kw), 'ppl', m.bld.people);
  for (let k = 0; k < 360; k++) { m._step(10); }
}
await app.stop();
process.exit(0);
