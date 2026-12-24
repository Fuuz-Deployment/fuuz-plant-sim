/*
 * site.ts — the site the fleet drives in: ACME Columbus distribution center (fictional), 120 m × 64 m.
 * Pure data, shared by the fleet runtime, the VDA 5050 publisher and the Fuuz dashboard layout (the map is
 * drawn from it, so it must stay plain JSON-able data).
 *
 *   y 64 ┌──────────────────────────────────────────────────────────────┐ north wall
 *        │ KIT-1 KIT-2  PARK-1 … PARK-5                LINE-1 LINE-2 LINE-3 │
 *   y 56 │ N010 ─ N020 ─ … ─────────────────────────────────── N110        │ north aisle
 *        │  │      [rack]   │   [rack]   │   [rack]   │  [rack]  │         │
 *  CHG-3/4 W38/W44  RK-05     RK-06      RK-07      RK-08         │
 *   y 32 │ M010 ─ M020 ─ … ─────────────────────────────────── M110 ─ PARK-6
 *  CHG-1/2 W20/W26  RK-01     RK-02      RK-03      RK-04   PACK-2│
 *        │                                                    PACK-1   │
 *        │  │      [rack]   │   [rack]   │   [rack]   │  [rack]  │         │
 *   y  8 │ S010 ─ S020 ─ … ─────────────────────────────────── S110        │ south aisle
 *        │      RCV-1 RCV-2 RCV-3                 SHP-1 SHP-2 SHP-3        │
 *   y  0 └──────────────────────────────────────────────────────────────┘ dock doors
 *
 * Aisle nodes every 10 m on three cross aisles (S, M, N); vertical aisles at x = 10, 30, 50, 70, 90, 110.
 * Every station is a dead-end spur off an aisle node (one robot at a time). Edges are bidirectional.
 */

export type ZoneKind = 'dock' | 'charge' | 'kit' | 'park' | 'line' | 'pack' | 'rack';
export type StationKind = 'receiving' | 'shipping' | 'rack' | 'pack' | 'kit' | 'line' | 'park' | 'charger';
export interface Zone { id: string; name: string; x: number; y: number; w: number; h: number; kind: ZoneKind }
export interface SiteNode { id: string; x: number; y: number; kind: string; station?: boolean }
export interface SiteEdge { id: string; a: string; b: string }
export interface Station { id: string; name: string; kind: StationKind; x: number; y: number; node: string; from: string; maxKw?: number }
export interface Site { id: string; name: string; mapId: string; mapVersion: string; width: number; height: number; zones: Zone[]; nodes: SiteNode[]; edges: SiteEdge[]; stations: Station[] }

export const SITE: Site = {
  id: 'acme-columbus-dc',
  name: 'ACME Columbus Distribution Center',
  mapId: 'COL-DC-L1',
  mapVersion: '3.2',
  width: 120, height: 64,
  /* background zones for the map (x, y, w, h in m) */
  zones: [
    { id: 'receiving', name: 'Receiving', x: 12, y: 0, w: 34, h: 6, kind: 'dock' },
    { id: 'shipping', name: 'Shipping', x: 74, y: 0, w: 34, h: 6, kind: 'dock' },
    { id: 'charging', name: 'Charging', x: 0, y: 16, w: 5, h: 32, kind: 'charge' },
    { id: 'kitting', name: 'Kitting supermarket', x: 14, y: 58, w: 22, h: 6, kind: 'kit' },
    { id: 'parking', name: 'Parking', x: 37, y: 58, w: 46, h: 6, kind: 'park' },
    { id: 'assembly', name: 'Light assembly line-side', x: 84, y: 58, w: 32, h: 6, kind: 'line' },
    { id: 'pack', name: 'Pack-out', x: 93, y: 11, w: 14, h: 18, kind: 'pack' },
    ...([[14, 12], [34, 12], [54, 12], [74, 12], [14, 37], [34, 37], [54, 37], [74, 37]] as const).map(([x, y], i): Zone => ({ id: 'rack' + (i + 1), name: 'Racks ' + 'ABCDEFGH'[i], x, y, w: 12, h: 15, kind: 'rack' }))
  ],
  nodes: [],
  edges: [],
  stations: []
};

const id3 = (x: number): string => String(x).padStart(3, '0');
const node = (id: string, x: number, y: number, kind = 'aisle', extra: { station?: boolean } = {}): string => { SITE.nodes.push({ id, x, y, kind, ...extra }); return id; };
const edge = (a: string, b: string): void => {
  const [p, q] = [a, b].sort() as [string, string];
  const id = `E-${p}-${q}`;
  if (!SITE.edges.some(e => e.id === id)) { SITE.edges.push({ id, a: p, b: q }); }
};

/* cross aisles */
const ROWS: Record<string, number> = { S: 8, M: 32, N: 56 };
for (const [r, y] of Object.entries(ROWS)) {
  for (let x = 10; x <= 110; x += 10) { node(r + id3(x), x, y); if (x > 10) { edge(r + id3(x - 10), r + id3(x)); } }
}
/* vertical aisles; x = 10 has the charger access nodes */
node('W20', 10, 20); node('W26', 10, 26); node('W38', 10, 38); node('W44', 10, 44);
for (const [a, b] of [['S010', 'W20'], ['W20', 'W26'], ['W26', 'M010'], ['M010', 'W38'], ['W38', 'W44'], ['W44', 'N010']] as const) { edge(a, b); }
for (const x of [30, 50, 70, 90, 110]) { edge('S' + id3(x), 'M' + id3(x)); edge('M' + id3(x), 'N' + id3(x)); }

/* stations: kind pick/drop places, chargers, parking */
function station(id: string, name: string, kind: StationKind, x: number, y: number, from: string, extra: { maxKw?: number } = {}): void {
  node(id, x, y, kind, { station: true });
  edge(from, id);
  SITE.stations.push({ id, name, kind, x, y, node: id, from, ...extra });
}
[20, 30, 40].forEach((x, i) => station(`RCV-${i + 1}`, `Receiving dock ${i + 1}`, 'receiving', x, 1, 'S' + id3(x)));
[80, 90, 100].forEach((x, i) => station(`SHP-${i + 1}`, `Shipping dock ${i + 1}`, 'shipping', x, 1, 'S' + id3(x)));
[20, 40, 60, 80].forEach((x, i) => station(`RK-0${i + 1}`, `Rack P&D ${'ABCD'[i]} (south)`, 'rack', x, 27, 'M' + id3(x)));
[20, 40, 60, 80].forEach((x, i) => station(`RK-0${i + 5}`, `Rack P&D ${'EFGH'[i]} (north)`, 'rack', x, 37, 'M' + id3(x)));
station('PACK-1', 'Pack station 1', 'pack', 100, 13, 'S100');
station('PACK-2', 'Pack station 2', 'pack', 100, 27, 'M100');
station('KIT-1', 'Kitting supermarket out', 'kit', 20, 63, 'N020');
station('KIT-2', 'Kitting empties in', 'kit', 30, 63, 'N030');
[90, 100, 110].forEach((x, i) => station(`LINE-${i + 1}`, `Assembly cell ${i + 1} line-side`, 'line', x, 63, 'N' + id3(x)));
[40, 50, 60, 70, 80].forEach((x, i) => station(`PARK-${i + 1}`, `Parking ${i + 1}`, 'park', x, 63, 'N' + id3(x)));
station('PARK-6', 'Parking 6', 'park', 119, 32, 'M110');
([['W20', 20], ['W26', 26], ['W38', 38], ['W44', 44]] as const).forEach(([from, y], i) => station(`CHG-${i + 1}`, `Charger ${i + 1}`, 'charger', 1, y, from, { maxKw: 3.6 }));

/* robot types: VDA 5050 factsheet data and the motion / battery model */
export type RobotKind = 'pallet' | 'cart' | 'tugger';
export type LoadType = 'EPAL' | 'CART' | 'TRAIN';
export interface RobotType {
  manufacturer: string; seriesName: string; seriesDescription: string;
  agvClass: string; agvKinematic: string; maxLoadMass: number; length: number; width: number; heightMax: number;
  speedMax: number; speedLoaded: number; accel: number; decel: number; cornerSpeed: number;
  batteryKwh: number; voltage: number; drainIdlePctH: number; drainDrivePctH: number; loadFactor: number; chargePctMin: number;
  handleS: { pick: number; drop: number }; loadType: LoadType; missions: string[];
}
export const TYPES: Record<RobotKind, RobotType> = {
  pallet: {
    manufacturer: 'ACME-Robotics', seriesName: 'PM-1500', seriesDescription: 'Autonomous pallet mover, 1500 kg, lift deck',
    agvClass: 'CARRIER', agvKinematic: 'DIFF', maxLoadMass: 1500, length: 1.9, width: 1.0, heightMax: 0.4,
    speedMax: 1.5, speedLoaded: 1.1, accel: 0.5, decel: 0.7, cornerSpeed: 0.4,
    batteryKwh: 9.6, voltage: 48, drainIdlePctH: 2, drainDrivePctH: 20, loadFactor: 0.45, chargePctMin: 1.2,
    handleS: { pick: 22, drop: 20 }, loadType: 'EPAL', missions: ['putaway', 'outbound']
  },
  cart: {
    manufacturer: 'ACME-Robotics', seriesName: 'CB-600', seriesDescription: 'Cart / shelf robot, 600 kg, under-ride hook',
    agvClass: 'CARRIER', agvKinematic: 'DIFF', maxLoadMass: 600, length: 1.2, width: 0.8, heightMax: 0.35,
    speedMax: 1.8, speedLoaded: 1.4, accel: 0.8, decel: 1.0, cornerSpeed: 0.6,
    batteryKwh: 4.8, voltage: 48, drainIdlePctH: 2.5, drainDrivePctH: 24, loadFactor: 0.3, chargePctMin: 1.6,
    handleS: { pick: 12, drop: 10 }, loadType: 'CART', missions: ['replenish', 'empties']
  },
  tugger: {
    manufacturer: 'VectorMotion', seriesName: 'VM-T3', seriesDescription: 'Autonomous tugger, 3 carts / 2000 kg train',
    agvClass: 'TUGGER', agvKinematic: 'DIFF', maxLoadMass: 2000, length: 2.2, width: 0.9, heightMax: 1.3,
    speedMax: 1.6, speedLoaded: 1.2, accel: 0.4, decel: 0.6, cornerSpeed: 0.4,
    batteryKwh: 12.0, voltage: 24, drainIdlePctH: 1.8, drainDrivePctH: 16, loadFactor: 0.6, chargePctMin: 1.0,
    handleS: { pick: 30, drop: 18 }, loadType: 'TRAIN', missions: ['milkrun', 'empties']
  }
};

/* the fleet: serial numbers are the VDA 5050 serialNumber (topic segment) */
export interface RobotDef { serial: string; type: RobotKind; home: string }
export const ROBOTS: RobotDef[] = [
  { serial: 'PM-01', type: 'pallet', home: 'PARK-1' },
  { serial: 'PM-02', type: 'pallet', home: 'PARK-2' },
  { serial: 'PM-03', type: 'pallet', home: 'CHG-1' },
  { serial: 'PM-04', type: 'pallet', home: 'PARK-3' },
  { serial: 'CB-01', type: 'cart', home: 'PARK-4' },
  { serial: 'CB-02', type: 'cart', home: 'CHG-2' },
  { serial: 'CB-03', type: 'cart', home: 'PARK-5' },
  { serial: 'TUG-01', type: 'tugger', home: 'KIT-2' },
  { serial: 'TUG-02', type: 'tugger', home: 'CHG-3' },
  { serial: 'TUG-03', type: 'tugger', home: 'PARK-6' }
];

/* mission templates: stops are [station kind or id list, action]; ratePerH is the default demand */
export type StopAction = 'pick' | 'drop' | 'startCharging' | null;
export interface MissionTemplate { name: string; types: RobotKind[]; ratePerH: number; slaS: number; priority: number; stops: Array<[string[], StopAction]> }
export const MISSIONS: Record<string, MissionTemplate> = {
  putaway: { name: 'Putaway', types: ['pallet'], ratePerH: 30, slaS: 900, priority: 2, stops: [[['RCV-1', 'RCV-2', 'RCV-3'], 'pick'], [['RK-01', 'RK-02', 'RK-03', 'RK-04', 'RK-05', 'RK-06', 'RK-07', 'RK-08'], 'drop']] },
  outbound: { name: 'Outbound to dock', types: ['pallet'], ratePerH: 26, slaS: 720, priority: 1, stops: [[['PACK-1', 'PACK-2'], 'pick'], [['SHP-1', 'SHP-2', 'SHP-3'], 'drop']] },
  replenish: { name: 'Pick-face replenishment', types: ['cart'], ratePerH: 36, slaS: 600, priority: 2, stops: [[['RK-01', 'RK-02', 'RK-03', 'RK-04', 'RK-05', 'RK-06', 'RK-07', 'RK-08'], 'pick'], [['PACK-1', 'PACK-2'], 'drop']] },
  milkrun: { name: 'Line-side milk run', types: ['tugger'], ratePerH: 10, slaS: 1500, priority: 1, stops: [[['KIT-1'], 'pick'], [['LINE-1'], 'drop'], [['LINE-2'], 'drop'], [['LINE-3'], 'drop']] },
  empties: { name: 'Empty cart return', types: ['cart', 'tugger'], ratePerH: 12, slaS: 1200, priority: 3, stops: [[['LINE-1', 'LINE-2', 'LINE-3'], 'pick'], [['KIT-2'], 'drop']] }
};

/* lookups by an id that may come from outside: no Object.prototype keys */
const byId = <T extends { id: string }>(l: T[]): Record<string, T> => Object.assign(Object.create(null) as Record<string, T>, Object.fromEntries(l.map(x => [x.id, x])));
export const nodeById: Record<string, SiteNode> = byId(SITE.nodes);
export const stationById: Record<string, Station> = byId(SITE.stations);
