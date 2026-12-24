/*
 * fleet-config.ts — the fleet model's settings (settings.fleet) and the scenario controls (address { fleetControl }).
 * Plain data, in its own module so the settings / address schemas (server/schemas.ts) and the fleet runtime
 * (fleet.ts, which re-exports both) can share it without an import cycle.
 */

export interface MinMax { min: number; max: number }

export interface FleetConfig {
  startTime: string;
  utcOffsetH: number; firstShiftStartH: number; shiftHours: number;
  demandPct: number;
  horizon: number;
  lowBatteryPct: number; criticalBatteryPct: number; chargeTargetPct: number; opportunityPct: number; releaseMinPct: number;
  estopMtbfS: number; obstacleMtbfS: number; locLossMtbfS: number; driveFaultMtbfS: number;
  aisleBlockMtbfS: number; chargerFaultMtbfS: number;
  estopResetS: MinMax; obstacleClearS: MinMax; locRecoverS: MinMax;
  repairS: MinMax; aisleBlockS: MinMax; chargerRepairS: MinMax;
  trafficReplanS: number; deadlockS: number; obstacleReplanS: number; maxQueue: number; batteryStart: MinMax;
}

export const DEFAULT_FLEET: FleetConfig = {
  startTime: '',                 /* ISO start of the fleet clock; empty = wall clock */
  utcOffsetH: -5, firstShiftStartH: 6, shiftHours: 8,
  demandPct: 100,                /* mission demand, % of the templates' ratePerH */
  horizon: 2,                    /* nodes reserved ahead of a robot (the VDA 5050 released base) */
  lowBatteryPct: 25, criticalBatteryPct: 12, chargeTargetPct: 90, opportunityPct: 55, releaseMinPct: 50,
  estopMtbfS: 28800, obstacleMtbfS: 2400, locLossMtbfS: 43200, driveFaultMtbfS: 86400,   /* per robot, simulated s */
  aisleBlockMtbfS: 10800, chargerFaultMtbfS: 43200,                                       /* site */
  estopResetS: { min: 40, max: 150 }, obstacleClearS: { min: 3, max: 35 }, locRecoverS: { min: 60, max: 240 },
  repairS: { min: 600, max: 1500 }, aisleBlockS: { min: 300, max: 900 }, chargerRepairS: { min: 600, max: 1800 },
  trafficReplanS: 6, deadlockS: 40, obstacleReplanS: 15, maxQueue: 40, batteryStart: { min: 30, max: 95 }
};

/* settings.missionSource: who the fleet's missions come from (server/fuuz-missions.ts) */
export const MISSION_SOURCES = ['simulator', 'fuuz', 'manual'] as const;
export type MissionSource = typeof MISSION_SOURCES[number];

export const CONTROLS = ['EStop', 'Obstacle', 'LocalizationLoss', 'DriveFault', 'LowBattery', 'BlockAisle', 'ChargerFault', 'ClearFaults', 'Mission', 'DemandPct'] as const;
export type Control = typeof CONTROLS[number];
