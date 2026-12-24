/*
 * vda.ts — VDA 5050 2.0 message bodies for one robot of the fleet runtime (pure functions, no MQTT).
 *
 * Topics: <interfaceName>/<majorVersion>/<manufacturer>/<serialNumber>/<topic>
 *   state          QoS 0, on every event and at least every stateIntervalMs (standard: max 30 s)
 *   visualization  QoS 0, every visualizationIntervalMs: header + agvPosition + velocity
 *   connection     QoS 1 retained: ONLINE / OFFLINE, CONNECTIONBROKEN as the Will
 *   factsheet      QoS 1 retained (2.0): on connect and on the factsheetRequest instant action
 * The header (headerId per topic, +1 per message; timestamp ISO 8601 UTC; version; manufacturer; serialNumber)
 * is added by the publisher.
 */
import { SITE, nodeById } from './site.ts';
import type { FleetRuntime, Robot } from './fleet.ts';

export const VDA_VERSION = '2.0.0';
const r3 = (x: number): number => Math.round(x * 1000) / 1000;

/* state body (without the header) */
export function stateBody(fleet: FleetRuntime, r: Robot) {
  const o = r.order;
  /* a master control's order is reported by its own nodes and sequence ids, a fleet order by the robot's */
  const m = o?.master, at = m && m.pos >= 0 ? o.nodes[m.pos] : undefined;
  const passed = m ? at?.sequenceId ?? -1 : r.seq;
  /* the order's nodes / edges still to traverse; released = within the robot's reserved base */
  const reservedTo = Math.min(r.route.length, fleet.cfg.horizon + 1);
  const ahead = new Set(r.route.slice(0, reservedTo));
  const nodeStates = o && !o.done ? o.nodes.filter(n => n.sequenceId > passed).map(n => {
    const p = nodeById[n.nodeId]!;
    return { nodeId: n.nodeId, sequenceId: n.sequenceId, released: m ? !!n.released : ahead.has(n.nodeId), nodeDescription: p.station ? p.id : undefined,
      nodePosition: { x: p.x, y: p.y, mapId: SITE.mapId } };
  }) : [];
  const edgeStates = o && !o.done ? o.edges.filter(e => e.sequenceId > passed).map(e => ({ edgeId: e.edgeId, sequenceId: e.sequenceId, released: m ? !!o.nodes.find(n => n.sequenceId > e.sequenceId)?.released : ahead.has(e.endNodeId) })) : [];
  const actionStates = [...(o ? o.actions.map(a => ({ actionId: a.actionId, actionType: a.actionType, actionStatus: a.status, actionDescription: `${a.actionType} at ${a.nodeId}`, resultDescription: a.result })) : []), ...r.instant];
  const T = r.T;
  const info = [
    { infoType: 'robotState', infoLevel: 'INFO', infoDescription: r.state, infoReferences: [] },
    ...(r.mission ? [{ infoType: 'mission', infoLevel: 'INFO', infoDescription: `${r.mission.id} ${r.mission.name}: stop ${r.mission.leg + 1}/${r.mission.stops.length} ${r.mission.stops.map(s => s.station).join(' > ')}`,
      infoReferences: [{ referenceKey: 'missionId', referenceValue: r.mission.id }] }] : []),
    ...(r.wait ? [{ infoType: 'waiting', infoLevel: 'INFO', infoDescription: r.wait.for === 'traffic' ? `traffic: ${r.wait.what} held by ${r.wait.by}` : `${r.wait.for}: ${r.wait.what}`, infoReferences: [] }] : [])
  ];
  const volts = T.voltage * (0.92 + 0.13 * r.battery / 100);
  const reach = Math.round((r.battery / (T.drainDrivePctH / (T.speedMax * 3600))) * (r.soh / 100));
  return {
    orderId: o ? o.orderId : '', orderUpdateId: o ? o.orderUpdateId : 0, zoneSetId: SITE.mapId,
    lastNodeId: at && !o!.done ? at.nodeId : r.node, lastNodeSequenceId: m ? at?.sequenceId ?? 0 : r.seq,
    driving: r.v > 0.01, paused: !!r.paused, newBaseRequest: m ? !o.done && o.nodes.some(n => !n.released) && o.nodes.filter(n => n.released && n.sequenceId > passed).length < 2 : !!(o && !o.done && r.route.length > reservedTo && reservedTo < 2),
    distanceSinceLastNode: r.seg ? r3(r.seg.from === r.node ? r.seg.s : r.seg.len - r.seg.s) : 0,
    operatingMode: r.mode,
    nodeStates, edgeStates,
    agvPosition: position(r),
    velocity: { vx: r3(r.v), vy: 0, omega: 0 },
    loads: r.loads.map((l, i) => ({ loadId: l.loadId, loadType: l.loadType, loadPosition: r.type === 'tugger' ? `cart${i + 1}` : 'deck', weight: l.weight })),
    actionStates,
    batteryState: { batteryCharge: Math.round(r.battery * 10) / 10, batteryVoltage: Math.round(volts * 10) / 10, batteryHealth: Math.round(r.soh), charging: !!r.charging, reach },
    errors: fleet.errors(r),
    information: info,
    safetyState: { eStop: r.estop ? 'MANUAL' : 'NONE', fieldViolation: !!r.obstacle }
  };
}

export function position(r: Robot) {
  return { x: r.x, y: r.y, theta: r.theta, mapId: SITE.mapId, mapDescription: SITE.name, positionInitialized: !r.lost, localizationScore: r.locScore, deviationRange: r.lost ? 2.5 : 0.03 };
}

export function visualizationBody(r: Robot) {
  return { agvPosition: position(r), velocity: { vx: Math.round(r.v * 1000) / 1000, vy: 0, omega: 0 } };
}

export function factsheetBody(r: Robot) {
  const T = r.T;
  return {
    typeSpecification: { seriesName: T.seriesName, seriesDescription: T.seriesDescription, agvKinematic: T.agvKinematic, agvClass: T.agvClass, maxLoadMass: T.maxLoadMass,
      localizationTypes: ['NATURAL', 'REFLECTOR'], navigationTypes: ['AUTONOMOUS', 'VIRTUAL_LINE_GUIDED'] },
    physicalParameters: { speedMin: 0.05, speedMax: T.speedMax, accelerationMax: T.accel, decelerationMax: T.decel, heightMin: 0.25, heightMax: T.heightMax, width: T.width, length: T.length },
    protocolLimits: { maxStringLens: { msgLen: 65535, topicSerialLen: 16, topicElemLen: 32, idLen: 64, idNumericalOnly: false, enumLen: 32, loadIdLen: 32 },
      maxArrayLens: { 'order.nodes': 64, 'order.edges': 63, 'node.actions': 4, 'edge.actions': 2, 'actions.actionsParameters': 8, instantActions: 8, 'state.nodeStates': 64, 'state.edgeStates': 63, 'state.loads': 3, 'state.actionStates': 16, 'state.errors': 16, 'state.information': 8 },
      timing: { minOrderInterval: 0.5, minStateInterval: 0.5, defaultStateInterval: 5, visualizationInterval: 1 } },
    protocolFeatures: {
      optionalParameters: [{ parameter: 'order.nodes.nodePosition.allowedDeviationTheta', support: 'SUPPORTED' }, { parameter: 'state.distanceSinceLastNode', support: 'SUPPORTED' }],
      agvActions: [
        { actionType: 'pick', actionScopes: ['NODE'], actionDescription: r.type === 'tugger' ? 'Hitch carts' : 'Lift load' },
        { actionType: 'drop', actionScopes: ['NODE'], actionDescription: r.type === 'tugger' ? 'Release cart' : 'Lower load' },
        { actionType: 'startCharging', actionScopes: ['NODE', 'INSTANT'] },
        { actionType: 'startPause', actionScopes: ['INSTANT'] }, { actionType: 'stopPause', actionScopes: ['INSTANT'] },
        { actionType: 'cancelOrder', actionScopes: ['INSTANT'] }, { actionType: 'initPosition', actionScopes: ['INSTANT'] },
        { actionType: 'stateRequest', actionScopes: ['INSTANT'] }, { actionType: 'factsheetRequest', actionScopes: ['INSTANT'] }
      ]
    },
    agvGeometry: { envelopes2d: [{ set: 'base', polygonPoints: [{ x: -T.length / 2, y: -T.width / 2 }, { x: T.length / 2, y: -T.width / 2 }, { x: T.length / 2, y: T.width / 2 }, { x: -T.length / 2, y: T.width / 2 }] }] },
    loadSpecification: { loadPositions: r.type === 'tugger' ? ['cart1', 'cart2', 'cart3'] : ['deck'], loadSets: [{ setName: 'default', loadType: T.loadType, maxWeight: T.maxLoadMass }] }
  };
}
