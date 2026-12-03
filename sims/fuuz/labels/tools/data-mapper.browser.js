/*
 * data-mapper.browser.js: builds the label Data Mappings with the Fuuz Data Mapper's own engine, so the diagrams
 * open in the editor exactly as if they were drawn there. Run in the browser on
 * /system/orchestration/dataMappingEditor (no mapping open), after loading this file:
 *
 *   const specs = await (await fetch('<url of node tools/mappings.mjs specs output>')).json();
 *   const out = await window.buildLabelMappings(specs);   // [{ flowId, mapping, diagram, result, error }]
 *
 * then save `out` to a file and run `node tools/mappings.mjs import <file>` (writes mappings/<flowId>.json).
 * Nothing is saved to the tenant: the installer creates the DataMapping records from mappings/*.json.
 * Uses the editor's internals (React component instance, diagram engine): if a platform update renames them, the
 * error says which one is missing.
 */
(function () {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function editor() {
    for (const el of document.querySelectorAll('div')) {
      const fk = Object.keys(el).find(k => k.startsWith('__reactFiber'));
      if (!fk) { continue; }
      let f = el[fk], n = 0;
      while (f && n < 60) { const s = f.stateNode; if (s && s.compileDataMapping && s.engine) { return s; } f = f.return; n++; }
    }
    throw new Error('The Data Mapping editor component was not found (open /system/orchestration/dataMappingEditor).');
  }

  async function buildOne(ed, spec) {
    const E = ed.engine;
    ed.props.newMapping({ inputSchema: spec.graph.inputSchema, outputSchema: spec.graph.outputSchema });
    await sleep(800);
    await E.resetDiagramModel();
    E.setInputSchema(spec.graph.inputSchema);
    E.setOutputSchema(spec.graph.outputSchema);
    if (E.initializeSchemaNodes) { await E.initializeSchemaNodes(); }
    await sleep(800);
    const M = E.getDiagramModel();
    const inN = M.getNodes().find(n => n.getType() === 'inputSchema');
    const outN = M.getNodes().find(n => n.getType() === 'outputSchema');
    if (!inN || !outN) { throw new Error('the schema nodes were not created'); }
    inN.setPosition(0, 0);
    const helpers = spec.graph.nodes;
    outN.setPosition(1040, 0);
    const byKey = { in: inN, out: outN };
    let y = 0;
    for (const h of helpers) {
      const f = E.getFactoryForNode(h.type);
      const u = f.generateModel({ initialConfig: { type: h.type, extras: { name: h.name } } });
      u.setPosition(h.type === 'lookupTable' || h.key.startsWith('add:') ? 300 : 620, y);
      y += h.type === 'lookupTable' ? 160 : 96;
      M.addNode(u);
      byKey[h.key] = u;
    }
    for (const h of helpers) {
      const u = byKey[h.key];
      for (const [k, v] of Object.entries(h.data)) {
        u.updateData({ field: k, value: k === 'source' ? byKey[v].getID() : v });
      }
      if (u.syncPorts) { u.syncPorts(); }
    }
    await sleep(300);
    const uuid = () => crypto.randomUUID();
    const fieldPort = (node, path, dir) => {
      const fm = node.fieldManager;
      const fl = fm.getFieldByPath(path) || fm.addField(node.generateFieldModel({ id: uuid(), dataPath: path }));
      return fm.getFieldPorts(fl)[dir];
    };
    const port = (end, dir) => {
      const node = byKey[end.node];
      if (end.node === 'in' || end.node === 'out') { return fieldPort(node, end.path, dir); }
      if (!end.path.length) { return dir === 'out' ? node.getHeaderOutputPort() : node.getHeaderInputPort(); }
      const p = node.portManager.getPortList().find(x => x.options.direction === dir && JSON.stringify(x.dataPath) === JSON.stringify(end.path));
      if (!p) { throw new Error(`${spec.flowId}: no ${dir} port ${end.path.join('.')} on ${end.node}`); }
      return p;
    };
    for (const e of spec.graph.edges) {
      const s = port(e.from, 'out'), t = port(e.to, 'in');
      if (!s || !t) { throw new Error(`${spec.flowId}: missing port for ${JSON.stringify(e)}`); }
      M.linkPorts(s, t);
    }
    await sleep(500);
    let error;
    const result = await ed.executeDataMapping(spec.payload, { onError: e => { error = String((e && e.message) || e); } });
    const mapping = ed.compileDataMapping();
    const diagram = M.serialize();
    return { flowId: spec.flowId, dataMappingId: spec.dataMappingId, mapping, diagram, result, error };
  }

  window.buildLabelMappings = async function (specs) {
    const ed = editor();
    const out = [];
    for (const s of specs) {
      try { out.push(await buildOne(ed, s)); } catch (e) { out.push({ flowId: s.flowId, error: String(e && e.stack || e) }); }
    }
    return out;
  };
})();
