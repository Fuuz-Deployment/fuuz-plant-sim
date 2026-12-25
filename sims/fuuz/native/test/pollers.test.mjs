/*
 * The edge poll flows (weigh scale, i3X, AI pod, MTConnect): a machine is reported unreachable only when reading it
 * failed. A snapshot the ingest server did not take is another fault: it is logged and never posted a second time.
 * Run for both readings of a tryCatch node: its catch covers the whole route after it, or only the nodes linked to it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build as scale } from '../../../apps/weigh-scale/fuuz/build.mjs';
import { build as i3x } from '../../../apps/i3x-packaging/fuuz/build.mjs';
import { build as aidc } from '../../../apps/ai-datacenter/fuuz/build.mjs';
import { build as mtc } from '../../../apps/mtconnect-cnc/fuuz/build.mjs';

const POLLERS = {
  simsScalePoll: scale().data.dataFlows.find(f => f.header.id === 'simsScalePoll').version.flow.nodes,
  simsI3xPoll: i3x().flows[0].nodes, simsAidcPoll: aidc().flows[0].nodes, simsMtconnectPoll: mtc().flows[0].nodes
};

/* one poll: every node visited, in order. fails(id) says which node throws */
function poll(nodes, fails, wholeRoute) {
  const seen = [], by = id => nodes.find(n => n.id === id);
  const go = (id, caught, direct) => {
    const n = by(id);
    seen.push(id);
    assert.ok(seen.length < 200, 'the flow does not end');
    if (fails(id)) { if (caught) { caught.next.forEach(x => go(x, caught.outer)); } return; }
    if (n.type === 'tryCatch') {
      const next = n.data.catchNextNodes;
      n.data.tryNextNodes.forEach(x => go(x, next.length ? { next, outer: caught } : null, true));
    } else { n.data.nextNodes.forEach(x => go(x, wholeRoute || !direct ? caught : null)); }
  };
  go('poll', null);
  return seen;
}

for (const [id, nodes] of Object.entries(POLLERS)) {
  const machines = nodes.filter(n => n.type === 'tryCatch' && n.data.tryNextNodes.some(x => x.startsWith('get'))).length;
  for (const wholeRoute of [true, false]) {
    test(`${id}: a refused snapshot is not an unreachable machine (catch covers ${wholeRoute ? 'the whole route' : 'the linked nodes'})`, () => {
      const lost = poll(nodes, x => x === 'post', wholeRoute);
      assert.deepEqual(lost.filter(x => x.startsWith('down')), [], 'nothing is reported unreachable');
      assert.equal(lost.filter(x => x === 'post').length, machines, 'one post per machine');
      assert.equal(lost.filter(x => x === 'lost').length, machines, 'and one log line');
      const off = poll(nodes, x => x.startsWith('get'), wholeRoute);
      assert.equal(off.filter(x => x.startsWith('down')).length, machines);
      assert.equal(off.filter(x => x === 'post').length, machines, 'an unreachable machine is posted once');
    });
  }
}

test('the MTConnect example listener is installed inactive and logs no payload', () => {
  const f = mtc().flows.find(x => x.id === 'simsMtconnectListener');
  assert.equal(f.header.active, false);
  assert.ok(f.nodes.filter(n => n.type === 'log').every(n => n.data.includePayload === false));
});
