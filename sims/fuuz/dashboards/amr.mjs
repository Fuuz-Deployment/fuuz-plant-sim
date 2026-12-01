/*
 * amr.mjs: the AMR fleet dashboard (apps/mqtt-amr-fleet). Same shape as devices.mjs, which appends it to DEVICES.
 *
 * kind 'amr': the page parses the five mqttTopics subscriptions itself (page.js ingestAmr): VDA 5050 state /
 * visualization / connection / factsheet per robot, and the fleet manager's kpi / missions / events / status.
 * Fleet KPIs become keys 'k:<field>' (tiles, trends), each robot's battery 'r:<serial>:battery'.
 * Widgets: amrmap (live site map, drawn from `amr.site`), amrrequest (the "your missions" tracker; missions are sent with
 * the screen's native request form, whose inline flow runs `amr.requestFlow`, see build.mjs), amrrobots (one row per robot), amrmissions {which:
 * queue|active}, amralerts (active robot errors, closed aisles, chargers), amrevents (fleet event log), tree source 'amr'.
 */
import { SITE, ROBOTS, TYPES } from '../../apps/mqtt-amr-fleet/src/site.mjs';
import { REQUEST_FLOW } from './amr-flow.mjs';

const G = 'plant-sim-gateway';
const TEAL = '#00897b', BLUE = '#0288d1', AMBER = '#ed6c02', PURPLE = '#3949ab', GREEN = '#2e7d32';

/* the map as the page needs it: plain numbers, no derived lookups */
const site = {
  name: SITE.name, mapId: SITE.mapId, width: SITE.width, height: SITE.height,
  zones: SITE.zones.map(({ id, name, x, y, w, h, kind }) => ({ id, name, x, y, w, h, kind })),
  nodes: SITE.nodes.map(({ id, x, y, station }) => ({ id, x, y, s: station ? 1 : 0 })),
  edges: SITE.edges.map(({ id, a, b }) => ({ id, a, b })),
  stations: SITE.stations.map(({ id, name, kind, x, y }) => ({ id, name, kind, x, y }))
};
const robots = ROBOTS.map(r => ({ serial: r.serial, type: r.type, manufacturer: TYPES[r.type].manufacturer, model: TYPES[r.type].seriesName, length: TYPES[r.type].length, width: TYPES[r.type].width }));

export const AMR = {
  package: 'simsAmr', module: 'simsAmr', screenId: 'plantSimAmrFleetDashboard', menuIcon: 'robot', device: 'simsAmrFleetMqtt', gateway: G,
  driverType: 'mqtt', driver: 'mqttClient', subType: 'mqttTopics', kind: 'amr',
  screen: 'Plant Sim AMR Fleet Dashboard', route: 'AMR Fleet Dashboard', icon: 'amr',
  title: 'ACME Columbus DC · AMR Fleet', subtitle: 'VDA 5050 2.0 over MQTT · 10 autonomous mobile robots (pallet movers, cart robots, tuggers) and their fleet manager',
  chips: ['MQTT', 'mqttClient', 'VDA 5050 2.0', '10 AMRs', 'Fleet manager KPIs'],
  amr: { site, robots, fleetPrefix: 'acme/columbus-dc/fleet', requestFlow: REQUEST_FLOW },
  /* flows the dashboard runs besides the shared render flow (access.mjs allows them, package.mjs ships them) */
  flows: [REQUEST_FLOW],
  subs: {
    state: { label: 'VDA 5050 state', note: 'uagv/v2/<manufacturer>/+/state: order, position, battery, loads, actions, errors' },
    visualization: { label: 'VDA 5050 visualization', note: 'uagv/v2/<manufacturer>/+/visualization: position and velocity, 1 Hz' },
    connection: { label: 'VDA 5050 connection', note: 'ONLINE / OFFLINE / CONNECTIONBROKEN (Last Will), retained: sent when a robot connects', retained: true },
    factsheet: { label: 'VDA 5050 factsheet', note: 'type, physical parameters, supported actions, retained: sent when a robot connects', retained: true },
    fleet: { label: 'Fleet manager', note: 'acme/columbus-dc/fleet/#: kpi, missions, events, status' }
  },
  sections: [
    { title: 'Fleet performance', cols: 'g4', widgets: [
      { type: 'kpi', key: 'k:availabilityPct', label: 'Fleet availability', unit: '%', dp: 0 },
      { type: 'kpi', key: 'k:utilizationPct', label: 'Utilization (30 min)', unit: '%', dp: 1 },
      { type: 'kpi', key: 'k:missionsPerHour', label: 'Missions per hour', unit: '/h', dp: 0 },
      { type: 'kpi', key: 'k:onTimePct', label: 'On-time missions', unit: '%', dp: 1 },
      { type: 'kpi', key: 'k:avgMissionTimeS', label: 'Avg mission time', unit: 's', dp: 0 },
      { type: 'kpi', key: 'k:queueLength', label: 'Missions queued', dp: 0 },
      { type: 'kpi', key: 'k:avgBatteryPct', label: 'Avg battery', unit: '%', dp: 0 },
      { type: 'counter', key: 'k:missionsCompletedShift', label: 'Completed this shift' } ] },
    { title: 'Live fleet map', cols: 'g1', widgets: [{ type: 'amrmap', label: 'ACME Columbus DC · map COL-DC-L1', subtitle: 'Robots from VDA 5050 visualization / state · planned paths from the order · chargers and closed aisles from the fleet manager' }] },
    { title: 'Your missions', cols: 'g1', widgets: [{ type: 'amrrequest', label: 'Your missions', subtitle: 'Missions you send with the native Send mission request form at the top of the screen, followed live from the fleet manager (queued to done), with their robot and path highlighted on the map' }] },
    { title: 'Robots', cols: 'g1', widgets: [{ type: 'amrrobots', label: 'Fleet status', subtitle: 'One row per robot: state, battery, mission and order, position, errors' }] },
    { title: 'Missions', cols: 'g2', widgets: [
      { type: 'amrmissions', which: 'active', label: 'Active and recent missions' },
      { type: 'amrmissions', which: 'queue', label: 'Mission queue' } ] },
    { title: 'Alarms and events', cols: 'g2', widgets: [
      { type: 'amralerts', label: 'Active alerts', subtitle: 'Robot errors (VDA 5050 errors[]), closed aisles, chargers' },
      { type: 'amrevents', label: 'Fleet events', subtitle: 'acme/columbus-dc/fleet/events' } ] },
    { title: 'Trends', cols: 'g2', widgets: [
      { type: 'trend', label: 'Utilization and availability', unit: '%', series: [{ key: 'k:utilizationPct', label: 'Utilization', color: TEAL }, { key: 'k:availabilityPct', label: 'Availability', color: BLUE }] },
      { type: 'trend', label: 'Throughput', series: [{ key: 'k:missionsPerHour', label: 'Missions / h', color: GREEN }, { key: 'k:onTimePct', label: 'On time %', color: PURPLE }] },
      { type: 'trend', label: 'Battery', unit: '%', series: [{ key: 'k:avgBatteryPct', label: 'Average', color: TEAL }, { key: 'k:minBatteryPct', label: 'Lowest robot', color: AMBER }] },
      { type: 'trend', label: 'Queue and traffic', series: [{ key: 'k:queueLength', label: 'Queued', color: AMBER, step: true }, { key: 'k:activeMissions', label: 'Active', color: BLUE, step: true }, { key: 'k:trafficWaitsPerHour', label: 'Traffic waits / h', color: PURPLE }] } ] },
    { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'Fleet', subtitle: 'Robots (VDA 5050 state) and the fleet manager, live', source: 'amr' }] }
  ]
};
