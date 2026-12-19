/*
 * fuuz-wire-bms.mjs: the Fuuz device and subscriptions for the building management system simulator
 * (apps/bms-building), appended to fuuz-wire.mjs's DEVICES (same shape as fuuz-wire-factories.mjs).
 *
 * One modbusTCP device on the controller's host port on this computer (host.docker.internal:5611, from the gateway),
 * and one subscription per register block of the README's point map. 32-bit values are high word first (ABCD):
 * the gateway passes the raw words (swapEndianness false) and the dashboards decode them.
 */
export const BMS_BLOCKS = [
  ['BLD', 'Input Register', 0, 46, 'Building mode, alarm code and count, heartbeat, weather (OAT, RH, wet bulb, solar), average zone temperature, people, clock, mode and alarm text'],
  ['AHU1', 'Input Register', 100, 42, 'AHU-1 (offices): mode, fan state, supply / return / mixed air, fan speed and kW, duct static, filter dP, dampers, valves, airflow, coil loads'],
  ['AHU2', 'Input Register', 150, 42, 'AHU-2 (assembly): same layout as AHU-1'],
  ['ZONES1', 'Input Register', 200, 80, 'Zones Z101-Z104 (20 registers each): space temperature, effective setpoints, airflow, damper, reheat, discharge air, CO2, people, mode'],
  ['ZONES2', 'Input Register', 280, 80, 'Zones Z201-Z204 (same layout)'],
  ['PLANT', 'Input Register', 400, 60, 'Central plant: chiller and boiler states, CHWS / CHWR, tons, kW, kW/ton, pumps, tower, HWS and reset, firing rate, gas, makeup water'],
  ['LIGHT', 'Input Register', 500, 36, 'Lighting zones: level % and kW (LT101..LT204, LTEXT)'],
  ['METER', 'Input Register', 600, 36, 'Metering: kW, kWh, 15-minute demand, peak today, PF, V, A, sub-meters, water and gas'],
  ['STATUS', 'Discrete Input', 0, 39, 'Status bits: occupied, alarm, fire, fans, economizers, filters dirty, freeze stats, plant equipment, zone occupancy, lights on'],
  ['SP', 'Holding Register', 0, 41, 'Setpoints and schedule: zone setpoints, setbacks, deadband, supply air and static, CHWS, CWS, HWS reset, occupied start / end / days'],
  ['CMD', 'Coil', 0, 29, 'Commands and overrides: alarm ack, AHU / chiller / boiler enables, filter replaced, zone and lighting overrides']
];

export const bmsDevices = sub => [
  {
    id: 'simsBmsModbus', name: 'sims: ACME Columbus Building 1 BMS (building automation controller, Modbus TCP)', driver: 'modbusTCP', uiPort: 7111,
    configuration: { host: 'host.docker.internal', port: 5611, scanRateSeconds: 1 },
    async subscriptions() {
      return BMS_BLOCKS.map(([key, registerType, address, length, d]) => ({ t: { id: key }, row: sub(this.id, key, `${registerType} ${address}+${length}`, 'modbusValues', { address, length, registerType, swapEndianness: false, storeAndForward: false, continuousValues: true }, d) }));
    }
  }
];
