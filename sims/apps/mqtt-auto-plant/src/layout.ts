/*
 * layout.ts — the plant's devices, shared by the preset generator and the plant runtime.
 *
 * Every device is one Sparkplug B device (device_id = id) under the edge node of its shop, and one
 * UNS device at <unsPrefix>/<area>/<path>. A metric of a device is one core tag with
 * address { device: id, metric } and tag id tid(id, metric), e.g. tid('GA-LINE', 'Station1/VIN')
 * = 'GA_LINE_Station1_VIN'.
 */

export interface PlantDevice { id: string; edge: string; area: string; path: string; name: string }

export const DEVICES: PlantDevice[] = [
  { id: 'PL1', edge: 'Press-GW', area: 'press', path: 'press-line-1', name: 'Press line 1: 5-press tandem line, 2500 t head press' },
  { id: 'PL2', edge: 'Press-GW', area: 'press', path: 'press-line-2', name: 'Press line 2: servo transfer press, 2500 t' },
  { id: 'BIW-UB', edge: 'Body-GW', area: 'body', path: 'underbody', name: 'Underbody weld cell (8 robots)' },
  { id: 'BIW-FR', edge: 'Body-GW', area: 'body', path: 'framing', name: 'Framing station (12 robots)' },
  { id: 'BIW-RS', edge: 'Body-GW', area: 'body', path: 'respot', name: 'Respot cell (10 robots)' },
  { id: 'BIW-LINE', edge: 'Body-GW', area: 'body', path: 'biw-line', name: 'Body-in-white main line and body store' },
  { id: 'PT', edge: 'Paint-GW', area: 'paint', path: 'pretreatment', name: 'Pretreatment (phosphate) tunnel' },
  { id: 'ED', edge: 'Paint-GW', area: 'paint', path: 'ecoat', name: 'Cathodic e-coat (ELPO) tank' },
  { id: 'ED-OVEN', edge: 'Paint-GW', area: 'paint', path: 'ecoat-oven', name: 'E-coat cure oven' },
  { id: 'BOOTH-BC', edge: 'Paint-GW', area: 'paint', path: 'booth-base', name: 'Basecoat spray booth' },
  { id: 'BOOTH-CC', edge: 'Paint-GW', area: 'paint', path: 'booth-clear', name: 'Clearcoat spray booth' },
  { id: 'TC-OVEN', edge: 'Paint-GW', area: 'paint', path: 'topcoat-oven', name: 'Topcoat cure oven' },
  { id: 'PAINT-LINE', edge: 'Paint-GW', area: 'paint', path: 'paint-line', name: 'Paint conveyor, inspection and painted body store' },
  { id: 'GA-LINE', edge: 'Assembly-GW', area: 'assembly', path: 'ga-line', name: 'General assembly line (30 stations)' },
  { id: 'ANDON', edge: 'Assembly-GW', area: 'assembly', path: 'andon', name: 'GA andon system' },
  { id: 'EOL-ALIGN', edge: 'EOL-GW', area: 'eol', path: 'alignment', name: 'Wheel alignment stand' },
  { id: 'EOL-ROLL', edge: 'EOL-GW', area: 'eol', path: 'roll-test', name: 'Roll / dyno test' },
  { id: 'EOL-BRAKE', edge: 'EOL-GW', area: 'eol', path: 'brake-test', name: 'Brake test' },
  { id: 'EOL-WATER', edge: 'EOL-GW', area: 'eol', path: 'water-test', name: 'Water / leak test booth' },
  { id: 'EOL', edge: 'EOL-GW', area: 'eol', path: 'summary', name: 'End-of-line summary' },
  { id: 'OEE', edge: 'Plant-GW', area: 'plant', path: 'oee', name: 'OEE per shop and plant' },
  { id: 'SHIFT', edge: 'Plant-GW', area: 'plant', path: 'shift', name: 'Shift, plan and actual' },
  { id: 'ALARMS', edge: 'Plant-GW', area: 'plant', path: 'alarms', name: 'Plant alarm summary' }
];

export const tid = (dev: string, metric: string): string => dev.replace(/-/g, '_') + '_' + metric.replace(/[^A-Za-z0-9]+/g, '_');

/* Line / unit state codes, shared by every line (state code + text are both published). */
export const STATE = { IDLE: 0, RUNNING: 1, STARVED: 2, BLOCKED: 3, FAULT: 4, ANDON: 5, CHANGEOVER: 6, BREAK: 7 } as const;
export type State = typeof STATE[keyof typeof STATE];
export const STATE_TEXT = ['IDLE', 'RUNNING', 'STARVED', 'BLOCKED', 'FAULT', 'ANDON STOP', 'CHANGEOVER', 'BREAK'] as const satisfies Record<State, string>;

/* Scenario / test controls: tags with address { plantControl } (not published on MQTT). */
export const PLANT_CONTROLS = ['AndonPull', 'AndonReason', 'AndonHoldS', 'PressFault', 'PressDieChange', 'RobotFault', 'PaintStopS', 'EolLeakRate'] as const;
export type PlantControl = typeof PLANT_CONTROLS[number];
