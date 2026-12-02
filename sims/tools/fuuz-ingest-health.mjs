/*
 * fuuz-ingest-health.mjs: the health answer for the sims' ingest HTTP Servers on the gateway (MTConnect, i3X, AI pod).
 *
 * Each of those packages posts its snapshots into an HTTP Server device on the gateway through an HTTP Client device.
 * The HTTP Client checks its own status with a GET on its base URL (http://127.0.0.1:<port>/), and the HTTP Server
 * only answers the POSTs on its subscription paths, so the client showed "Request failed with status code 404" while
 * the data flowed fine. The HTTP Server relays any request on a configured endpoint path to a data flow
 * (express `all`, exact path), so a '/' endpoint backed by this flow makes that GET answer 200 { "ok": true }.
 *
 * The flow is shared (module simsShared, one id), so each package that has an ingest server includes it; installing a
 * second package updates the same record with the same content.
 */
export const INGEST_HEALTH_FLOW = 'simsIngestHealth';

/* the HTTP Server device's endpoints: '/' only, so the subscription paths are untouched */
export const ingestHealthEndpoints = () => [{ path: '/', dataFlowId: INGEST_HEALTH_FLOW }];

/* the flow, in the builders' flow shape ({ id, header, nodes, bindToGateway }): an Edge flow on the gateway */
export function ingestHealthFlow(log) {
  return {
    id: INGEST_HEALTH_FLOW,
    header: { name: INGEST_HEALTH_FLOW, dataFlowTypeId: 'Edge', moduleId: 'simsShared', active: true, logLevelId: 'Info',
      description: "Answers GET / on the sims ingest HTTP Servers (MTConnect, i3X, AI pod) with { ok: true }, so their HTTP Client status checks see 200 instead of 404. The '/' relay endpoint on each ingest server; bound to the gateway." },
    nodes: [
      { id: 'req', name: 'Request', type: 'request', logging: log, data: { nextNodes: ['resp'] } },
      { id: 'resp', name: 'OK', type: 'response', logging: log, data: { responseTransform: '{ "ok": true }', nextNodes: [] } }
    ],
    bindToGateway: true
  };
}
