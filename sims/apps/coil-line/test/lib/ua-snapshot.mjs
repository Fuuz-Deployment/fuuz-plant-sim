/*
 * ua-snapshot.mjs — everything a client can learn about the ns=1 address space of a server, as a
 * deterministic JSON object: the namespace array entry, then per node (in browse order) its node
 * class, browse name, display name, description, type definition, data type, value rank, access
 * levels, minimum sampling interval, EURange / EngineeringUnits, and its forward hierarchical and
 * HasTypeDefinition / HasProperty references. Values and timestamps are left out (they move).
 *
 * Used by test/parity.test.mjs (the new server) and scripts/snapshot-original.mjs (plant-sim).
 */
import * as opcua from 'node-opcua';

const { OPCUAClient, AttributeIds, NodeClass, BrowseDirection, resolveNodeId } = opcua;

const ATTRS = [
  ['nodeClass', AttributeIds.NodeClass], ['browseName', AttributeIds.BrowseName], ['displayName', AttributeIds.DisplayName],
  ['description', AttributeIds.Description], ['dataType', AttributeIds.DataType], ['valueRank', AttributeIds.ValueRank],
  ['accessLevel', AttributeIds.AccessLevel], ['userAccessLevel', AttributeIds.UserAccessLevel],
  ['minimumSamplingInterval', AttributeIds.MinimumSamplingInterval], ['eventNotifier', AttributeIds.EventNotifier]
];

const plain = v => {
  if (v === null || v === undefined) { return null; }
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') { return v; }
  if (v.text !== undefined || v.locale !== undefined) { return v.text ?? null; }              /* LocalizedText */
  if (v.namespaceIndex !== undefined && v.name !== undefined) { return v.namespaceIndex + ':' + v.name; }   /* QualifiedName */
  if (v.toString && v.constructor?.name === 'NodeId') { return v.toString(); }
  if (v.low !== undefined && v.high !== undefined) { return { low: v.low, high: v.high }; }  /* Range */
  if (v.displayName !== undefined && v.unitId !== undefined) { return { displayName: v.displayName?.text ?? null, description: v.description?.text ?? null, unitId: v.unitId, namespaceUri: v.namespaceUri }; }
  return JSON.parse(JSON.stringify(v));
};

export async function snapshotAddressSpace(endpointUrl, { rootFilter = id => id.startsWith('ns=1;') } = {}) {
  const client = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 2, initialDelay: 200, maxDelay: 500 }, requestedSessionTimeout: 60000 });
  await client.connect(endpointUrl);
  const session = await client.createSession();
  try {
    const nsArray = (await session.read({ nodeId: 'i=2255', attributeId: AttributeIds.Value })).value.value;
    const browse = async ids => {
      const out = [];
      for (let k = 0; k < ids.length; k += 200) {
        const chunk = ids.slice(k, k + 200);
        const res = await session.browse(chunk.map(nodeId => ({ nodeId, browseDirection: BrowseDirection.Forward, includeSubtypes: true, nodeClassMask: 0, resultMask: 63 })));
        out.push(...res);
      }
      return out;
    };
    /* roots: the ns=1 children of Objects */
    const [objs] = await browse(['i=85']);
    const roots = objs.references.filter(r => rootFilter(r.nodeId.toString())).map(r => r.nodeId.toString());
    const nodes = {};
    const order = [];
    let frontier = roots;
    const seen = new Set(roots);
    while (frontier.length) {
      const results = await browse(frontier);
      const next = [];
      for (let i = 0; i < frontier.length; i++) {
        const id = frontier[i];
        order.push(id);
        const refs = results[i].references || [];
        nodes[id] = {
          refs: refs.map(r => ({ type: r.referenceTypeId.toString(), target: r.nodeId.toString(), browseName: plain(r.browseName), nodeClass: NodeClass[r.nodeClass] }))
        };
        for (const r of refs) {
          const t = r.nodeId.toString();
          const hierarchical = r.referenceTypeId.toString() !== 'ns=0;i=40';   /* not HasTypeDefinition */
          if (hierarchical && t.startsWith('ns=1;s=') && !seen.has(t)) { seen.add(t); next.push(t); }
        }
      }
      frontier = next;
    }
    /* attributes */
    for (let k = 0; k < order.length; k += 100) {
      const ids = order.slice(k, k + 100);
      const req = ids.flatMap(nodeId => ATTRS.map(([, attributeId]) => ({ nodeId, attributeId })));
      const dvs = await session.read(req);
      ids.forEach((id, j) => {
        ATTRS.forEach(([name], a) => {
          const dv = dvs[j * ATTRS.length + a];
          if (dv.statusCode.value !== 0) { return; }   /* attribute does not exist for this node class */
          let v = plain(dv.value.value);
          if (name === 'nodeClass') { v = NodeClass[v]; }
          nodes[id][name] = v;
        });
      });
    }
    /* property values that describe a node (EURange, EngineeringUnits, EnumStrings …) */
    const props = [];
    for (const id of order) { for (const r of nodes[id].refs) { if (r.type === 'ns=0;i=46') { props.push([id, r]); } } }
    for (let k = 0; k < props.length; k += 200) {
      const chunk = props.slice(k, k + 200);
      const dvs = await session.read(chunk.map(([, r]) => ({ nodeId: resolveNodeId(r.target), attributeId: AttributeIds.Value })));
      chunk.forEach(([, r], j) => { r.value = plain(dvs[j].value.value); });
    }
    /* property nodes have node ids generated by the server (ns=1;i=…): compare them by browse name */
    for (const id of order) {
      for (const r of nodes[id].refs) { if (/^ns=1;i=/.test(r.target)) { r.target = '(generated)'; } }
      nodes[id].refs.sort((a, b) => (a.type + a.browseName + a.target).localeCompare(b.type + b.browseName + b.target));
    }
    return { namespaceUri: nsArray[1], namespaceArrayLength: nsArray.length, roots, order, nodes };
  } finally {
    try { await session.close(); } catch { /* gone */ }
    try { await client.disconnect(); } catch { /* gone */ }
  }
}
