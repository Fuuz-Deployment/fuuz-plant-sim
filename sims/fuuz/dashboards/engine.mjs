/*
 * engine.mjs: dashboard layouts for the plant-sim engine packages, one per shipped plant type. Same shape as lines.mjs;
 * devices.mjs appends them to DEVICES. Built from the same representative nodes the subscriptions use
 * (tools/fuuz-wire-engine.mjs engineNodes), so the two cannot drift apart.
 */
import { ENGINE_PLANTS, ENGINE_SIZE, engineNodes, unitOf } from '../../tools/fuuz-wire-engine.mjs';
import { STATES } from '../../../contracts/lib/resolve.mjs';

const G = 'sims-gateway';
const GREEN = '#2e7d32', AMBER = '#ed6c02', RED = '#d32f2f', BLUE = '#0288d1', GREY = '#757575', TEAL = '#00897b', PURPLE = '#7b1fa2';
const PALETTE = [TEAL, BLUE, PURPLE, AMBER, GREEN, RED, GREY];
/* the engine's machine states (contracts/lib/resolve.mjs STATES) */
const TONE = { Idle: GREY, Starting: BLUE, Running: GREEN, Slow: AMBER, Starved: AMBER, Blocked: AMBER, Changeover: BLUE, PlannedDown: GREY, Fault: RED, Maintenance: PURPLE };
const STATE = Object.fromEntries(STATES.map(s => [s, [s, TONE[s] || GREY]]));
const dp = t => (t.decimals ?? (t.dataType === 'Double' ? 1 : 0));

export function engineLayout(p) {
  const { plant, nodes } = engineNodes(p.plantType);
  const label = n => ({ state: `${n.machine} state`, good: `${n.machine} good count`, scrap: `${n.machine} scrap count`, signal: `${n.machine} ${n.tag.signal}` })[n.role];
  const subs = Object.fromEntries(nodes.map(n => [n.key, {
    label: label(n), ...(n.role === 'state' ? { map: STATE } : {}),
    ...(n.role === 'signal' ? { unit: unitOf(n.tag), dp: dp(n.tag) } : {})
  }]));
  const machines = [...new Set(nodes.map(n => n.machine))];
  const of = (m, role) => nodes.find(n => n.machine === m && n.role === role);
  const signals = nodes.filter(n => n.role === 'signal');
  const units = [...new Set(signals.map(n => unitOf(n.tag)))];
  return {
    package: p.id, module: p.id, screenId: `${p.id}Dashboard`, menuIcon: 'industry', device: p.id, gateway: G,
    driverType: 'opcua', driver: 'opcuaClient', subType: 'nodeValues',
    screen: `Plant Sim Engine ${p.name} Dashboard`, route: `Engine ${p.name} Dashboard`, icon: 'opcua',
    title: `${plant.site?.name || p.name} · plant-sim engine`,
    subtitle: `The ${p.plantType} plant type at size ${ENGINE_SIZE} on the plant-sim engine on this computer (opc.tcp :4850, ISA-95 node ids in ns=1)`,
    chips: ['OPC UA', 'opcuaClient', 'ISA-95 address space', `${nodes.length} nodes`],
    subs,
    sections: [
      { title: 'Machines', cols: 'g4', widgets: machines.flatMap(m => [
        of(m, 'state') && { type: 'state', key: of(m, 'state').key, label: of(m, 'state').machineName, map: STATE },
        of(m, 'signal') && { type: 'kpi', key: of(m, 'signal').key, label: `${m} ${of(m, 'signal').tag.signal}`, unit: unitOf(of(m, 'signal').tag), dp: dp(of(m, 'signal').tag) }
      ].filter(Boolean)) },
      { title: 'Counts', cols: 'g4', widgets: machines.flatMap(m => [
        of(m, 'good') && { type: 'counter', key: of(m, 'good').key, label: `${m} good` },
        of(m, 'scrap') && { type: 'counter', key: of(m, 'scrap').key, label: `${m} scrap` }
      ].filter(Boolean)) },
      { title: 'Trends', cols: 'g2', widgets: units.slice(0, 4).map(u => ({
        type: 'trend', label: u ? `Process values (${u})` : 'Process values', unit: u,
        series: signals.filter(n => unitOf(n.tag) === u).map((n, i) => ({ key: n.key, label: n.machine, color: PALETTE[i % PALETTE.length] }))
      })) }
    ]
  };
}

export const ENGINE = ENGINE_PLANTS.map(engineLayout);
