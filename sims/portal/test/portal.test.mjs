// node --test sims/portal/test/   (npm run test:portal from sims/)
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { catalog, parseCompose, familyOf } from '../catalog.mjs';
import { createLauncher } from '../launcher.mjs';

const SIMS = fileURLToPath(new URL('../..', import.meta.url));

test('catalog: every included app, UI ports from the compose defaults, brokers as support services', () => {
  const c = catalog(SIMS);
  const by = Object.fromEntries(c.map(s => [s.service, s]));
  assert.ok(c.length >= 30, `only ${c.length} services`);
  assert.equal(by['omron-nx102'].uiPort, 7045);
  assert.deepEqual(by['omron-nx102'].ports, [7045, 5545, 4945]);
  assert.equal(by['mqtt-broker'].support, true);
  assert.equal(by['mqtt-factory'].support, false);
  assert.equal(by['opcua-food-plant'].family, 'OPC UA');
  assert.equal(by['logix-l83e'].family, 'EtherNet/IP');
  assert.equal(by['historian'].title, 'Plant historian');
  const ui = c.filter(s => s.uiPort).map(s => s.uiPort);
  assert.equal(new Set(ui).size, ui.length, 'two services publish the same UI port');
});

test('parseCompose: fixed and variable ports, the first 8080 mapping is the UI', () => {
  const yml = ['# Thing. Runs alone: docker compose ...', 'services:', '  a:', '    image: x', '    ports:', '      - "${A_UI:-7001}:8080"   # ui', '      - "1883:1883"', '    volumes: []', '  b:', '    ports: ["9000:9000"]', 'volumes:', '  a-data:'].join('\n');
  const [a, b] = parseCompose(yml, 'thing', 'apps/thing/docker-compose.yml');
  assert.equal(a.title, 'Thing');
  assert.equal(a.uiPort, 7001);
  assert.deepEqual(a.ports, [7001, 1883]);
  assert.equal(b.service, 'b');
  assert.equal(b.support, true);
});

test('familyOf', () => {
  assert.equal(familyOf('OPC UA + Modbus TCP'), 'OPC UA + Modbus');
  assert.equal(familyOf('SAP OData V2 (S/4HANA, EWM)'), 'Business systems');
  assert.equal(familyOf('S7comm'), 'Siemens S7');
});

async function launcher() {
  const calls = [];
  const l = createLauncher({ token: 'tok-123', simsDir: SIMS, docker: 'definitely-not-docker', run: async (args, onLine) => { calls.push(args); onLine('done'); return 0; } });
  await new Promise(r => l.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${l.server.address().port}`;
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-launcher-token': 'tok-123', ...headers }, body: JSON.stringify(body) });
  return { l, base, post, calls };
}

test('launcher: token, JSON-only and catalog checks before anything runs', async () => {
  const { l, base, post, calls } = await launcher();
  try {
    assert.equal((await post('/up', { services: ['omron-nx102'] }, { 'x-launcher-token': 'nope' })).status, 401);
    assert.equal((await fetch(base + '/up', { method: 'POST', headers: { 'content-type': 'text/plain', 'x-launcher-token': 'tok-123' }, body: '{"services":["omron-nx102"]}' })).status, 415);
    assert.equal((await post('/up', { services: ['omron-nx102; rm -rf /'] })).status, 400);
    assert.equal((await post('/up', { services: [] })).status, 400);
    assert.equal(calls.length, 0);
    const r = await post('/launcher/up', { services: ['omron-nx102', 'omron-cp2e'] });
    assert.equal(r.status, 202);
    const { job } = await r.json();
    let j;
    for (let i = 0; i < 50; i++) { j = await (await fetch(`${base}/jobs/${job.id}`)).json(); if (j.state === 'ok') { break; } await new Promise(res => setTimeout(res, 10)); }
    assert.equal(j.state, 'ok');
    assert.deepEqual(calls[0].slice(-4), ['up', '-d', 'omron-nx102', 'omron-cp2e']);
    assert.ok(calls[0].includes('plant-sims'));
    await post('/stop', { services: ['template'] });
    await new Promise(res => setTimeout(res, 30));
    assert.deepEqual(calls[1].slice(-4), ['--profile', 'template', 'stop', 'template']);
    const s = await (await fetch(base + '/status')).json();
    assert.equal(s.docker.ok, false);
    assert.equal(s.jobs.length, 2);
  } finally { l.server.close(); }
});
