#!/usr/bin/env node
/*
 * Writes presets/acme-columbus-dc.json: the ACME Columbus distribution center AMR fleet.
 *   node scripts/make-preset.mjs
 * Edit this script (and src/site.ts for the map and fleet), not the JSON, then re-run it.
 *
 * Every tag is written by the fleet runtime (src/fleet.ts, `manual` generator, source 'model') except the
 * scenario controls (address { fleetControl }), which the UI, a scenario or a test writes. The MQTT messages are
 * built from the runtime, not from these tags: the tags are the config UI's view of the fleet.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ROBOTS, TYPES } from '../src/site.ts';

const M = (value = 0) => ({ type: 'manual', value });

export function buildPreset() {
  const tags = [];
  for (const r of ROBOTS) {
    const p = r.serial.replace(/-/g, '_'), T = TYPES[r.type];
    const t = (field, dataType, value, extra = {}) => tags.push({ id: `${p}_${field}`, name: `${r.serial}/${field}`, dataType, generator: M(value), address: { robot: r.serial, field }, ...extra });
    t('State', 'string', 'IDLE', { description: `${T.manufacturer} ${T.seriesName}: IDLE, MOVING, WAITING, PICKING, DROPPING, TO_CHARGER, CHARGING, PARKING, PAUSED, OBSTACLE, ESTOP, LOST, FAULT` });
    t('Battery', 'float32', 0, { unit: '%', decimals: 1, range: { min: 0, max: 100 } });
    t('X', 'float32', 0, { unit: 'm', decimals: 1 });
    t('Y', 'float32', 0, { unit: 'm', decimals: 1 });
    t('Speed', 'float32', 0, { unit: 'm/s', decimals: 2, range: { min: 0, max: T.speedMax } });
    t('Mission', 'string', '');
    t('Charging', 'bool', false);
    t('Errors', 'string', '', { description: 'Active VDA 5050 errorTypes, comma separated' });
  }
  const K = (kpi, dataType, unit, description) => tags.push({ id: 'Fleet_' + kpi, name: 'Fleet/' + kpi, dataType, generator: M(0), address: { kpi }, ...(unit ? { unit } : {}), ...(dataType === 'float32' ? { decimals: 1 } : {}), description });
  K('available', 'uint16', '', 'Robots without an e-stop, localization loss or fault');
  K('availabilityPct', 'float32', '%', 'Fleet availability');
  K('busy', 'uint16', '', 'Robots on a mission');
  K('charging', 'uint16', '', 'Robots charging');
  K('utilizationPct', 'float32', '%', 'Share of robot time on missions, rolling 30 min');
  K('missionsPerHour', 'float32', '/h', 'Missions completed per hour, rolling 1 h');
  K('missionsCompletedShift', 'uint32', '', 'Missions completed this shift');
  K('onTimePct', 'float32', '%', 'Missions completed before their due time (SLA)');
  K('avgMissionTimeS', 'uint32', 's', 'Average mission time, request to completion');
  K('queueLength', 'uint16', '', 'Missions waiting for a robot');
  K('activeMissions', 'uint16', '', 'Missions being executed');
  K('avgBatteryPct', 'float32', '%', 'Average state of charge');
  K('trafficWaitsPerHour', 'float32', '/h', 'Traffic waits per hour (node held by another robot)');
  K('distanceKmShift', 'float32', 'km', 'Distance driven by the fleet this shift');
  const C = (control, dataType, description) => tags.push({ id: 'Sim_' + control, name: 'Sim_' + control, dataType, writable: true, generator: M(dataType === 'string' ? '' : 0), address: { fleetControl: control }, description });
  C('EStop', 'string', 'Write a robot (PM-02, 2 or random): e-stop, reset after 40-150 s');
  C('Obstacle', 'string', 'Write a robot: obstacle in its protective field (it must be driving)');
  C('LocalizationLoss', 'string', 'Write a robot: localization lost until re-initialized (initPosition instant action, or 1-4 min)');
  C('DriveFault', 'string', 'Write a robot: drive fault, out of service 10-25 min; an unloaded mission is re-queued');
  C('LowBattery', 'string', 'Write a robot: battery drops to 14 %, it goes to charge after its mission');
  C('BlockAisle', 'string', 'Write an aisle edge (S040-S050) or random: closed 5-15 min, robots re-route');
  C('ChargerFault', 'string', 'Write a charger (CHG-2 or 2): out of service 10-30 min');
  C('ClearFaults', 'uint8', 'Write 1: clear every robot fault, aisle and charger');
  C('Mission', 'string', 'Write a mission type (putaway, outbound, replenish, milkrun, empties): request it now, priority 1');
  tags.push({ id: 'Sim_DemandPct', name: 'Sim_DemandPct', dataType: 'float32', unit: '%', writable: true, generator: M(100), address: { fleetControl: 'DemandPct' }, range: { min: 0, max: 300 }, description: 'Mission demand, % of the default rates (100 = ~114 missions/h)' });

  return {
    title: 'ACME Columbus DC AMR fleet',
    description: '10 AMRs (4 pallet movers, 3 cart robots, 3 tuggers) in a 120 x 64 m distribution center: VDA 5050 2.0 per robot plus the fleet manager (KPIs, missions, events, REST).',
    device: {
      name: 'ACME-Columbus-AMR-Fleet', description: 'ACME Columbus distribution center AMR fleet and fleet manager',
      identity: { vendor: 'ACME Robotics', model: 'FleetHub fleet manager', softwareVersion: '4.2.1' },
      updateMs: 1000, timeFactor: 1, seed: '20261130', run: 'run'
    },
    model: { initial: 'Operating', states: { Operating: {} } },
    groups: [],
    tags,
    alarms: [
      { id: 'AMR_ESTOP', code: 'AMR-E001', text: 'AMR emergency stop active', severity: 900, category: 'safety' },
      { id: 'AMR_LOCALIZATION', code: 'AMR-E010', text: 'AMR localization lost', severity: 800, category: 'navigation' },
      { id: 'AMR_DRIVE_FAULT', code: 'AMR-E020', text: 'AMR out of service (fault)', severity: 800, category: 'equipment' },
      { id: 'AMR_LOW_BATTERY', code: 'AMR-W030', text: 'AMR battery low', severity: 500, category: 'energy' },
      { id: 'AISLE_BLOCKED', code: 'SITE-W100', text: 'Aisle closed', severity: 400, category: 'traffic' },
      { id: 'CHARGER_FAULT', code: 'SITE-W110', text: 'Charger out of service', severity: 500, category: 'energy' },
      { id: 'TRAFFIC_DEADLOCK', code: 'FLT-E200', text: 'Traffic deadlock', severity: 700, category: 'traffic' },
      { id: 'MISSION_QUEUE_LATE', code: 'FLT-W210', text: 'Queued missions past due', severity: 600, category: 'service level' }
    ],
    scenarios: [
      { id: 'peak-wave', name: 'Outbound peak wave', description: 'Demand at 220 % for 20 min: the queue grows, utilization and missions/h climb, on-time drops; then back to normal.',
        steps: [{ atS: 0, action: 'write', tag: 'Sim_DemandPct', value: 220 }, { atS: 1200, action: 'write', tag: 'Sim_DemandPct', value: 100 }] },
      { id: 'estop-chain', name: 'E-stops in the pack area', description: 'Three robots e-stopped one after another (operators crossing).',
        steps: [{ atS: 0, action: 'write', tag: 'Sim_EStop', value: 'PM-01' }, { atS: 20, action: 'write', tag: 'Sim_EStop', value: 'CB-02' }, { atS: 45, action: 'write', tag: 'Sim_EStop', value: 'PM-03' }] },
      { id: 'aisle-closure', name: 'Main aisle closed', description: 'The middle cross aisle closes between M050 and M070: robots re-route via the south and north aisles.',
        steps: [{ atS: 0, action: 'write', tag: 'Sim_BlockAisle', value: 'M050-M060' }, { atS: 1, action: 'write', tag: 'Sim_BlockAisle', value: 'M060-M070' }] },
      { id: 'charger-outage', name: 'Charging bank outage', description: 'Chargers 1 and 2 fail: robots queue for the remaining two, battery levels sag.',
        steps: [{ atS: 0, action: 'write', tag: 'Sim_ChargerFault', value: 'CHG-1' }, { atS: 5, action: 'write', tag: 'Sim_ChargerFault', value: 'CHG-2' }] },
      { id: 'lost-tugger', name: 'Tugger loses localization', description: 'TUG-02 loses localization; it waits for an initPosition (or the operator after 1-4 min).',
        steps: [{ atS: 0, action: 'write', tag: 'Sim_LocalizationLoss', value: 'TUG-02' }] }
    ],
    randomFaults: [
      { target: 'device', type: 'commLoss', params: {}, mtbfS: 43200, durationS: { min: 10, max: 45 }, enabled: false }
    ],
    settings: {
      brokerUrl: '', username: '', password: '', mqttVersion: 4, keepaliveS: 30, reconnectDelayMs: 2000, clientIdPrefix: 'amr-fleet',
      interfaceName: 'uagv', majorVersion: 'v2', stateIntervalMs: 5000, visualizationIntervalMs: 1000, fleetIntervalMs: 5000,
      fleetTopic: 'acme/columbus-dc/fleet', missionSource: 'simulator', restPort: 8090, fleet: {}
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = new URL('../presets/acme-columbus-dc.json', import.meta.url);
  const p = buildPreset();
  fs.writeFileSync(out, JSON.stringify(p, null, 2) + '\n');
  console.log(`wrote presets/acme-columbus-dc.json: ${p.tags.length} tags`);
}
