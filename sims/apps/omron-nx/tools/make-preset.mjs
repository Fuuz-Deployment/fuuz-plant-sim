#!/usr/bin/env node
/*
 * Writes presets/*.json: one flow-wrapper program (the same variables and AT addresses) on four Omron
 * CPU personas. Run after changing the table:  node tools/make-preset.mjs   (from the app folder)
 *
 * Persona facts and their sources: PROTOCOL.md §2.
 */
import fs from 'node:fs';

/* id, Omron type, AT, core dataType, extra */
const V = (id, type, at, dataType, x = {}) => {
  const { gen, ...rest } = x;
  return { id, name: id, dataType, ...rest, generator: gen || { type: 'manual', value: dataType === 'bool' ? false : dataType === 'string' ? '' : 0 }, address: { var: id, type, ...(at ? { at } : {}) } };
};
const R = (id, at, x) => V(id, 'REAL', at, 'float32', { decimals: 3, ...x });

const TAGS = [
  /* commands (W0) and status bits (W1) — coils 0.. and 16.. */
  V('Cmd_Start', 'BOOL', 'W0.00', 'bool', { writable: true, description: 'HMI start (taken and reset by the program)' }),
  V('Cmd_Stop', 'BOOL', 'W0.01', 'bool', { writable: true, description: 'HMI stop' }),
  V('Cmd_Reset', 'BOOL', 'W0.02', 'bool', { writable: true, description: 'Fault reset' }),
  V('Cmd_AlarmAck', 'BOOL', 'W0.03', 'bool', { writable: true, description: 'Alarm acknowledge' }),
  V('Sts_Running', 'BOOL', 'W1.00', 'bool', { gen: { type: 'expr', expr: "state == 'Running'" } }),
  V('Sts_Faulted', 'BOOL', 'W1.01', 'bool', { gen: { type: 'expr', expr: "state == 'Jam' || state == 'RegFault'" } }),
  V('Sts_Starved', 'BOOL', 'W1.02', 'bool', { gen: { type: 'expr', expr: "state == 'Starved'" } }),
  V('Sts_Blocked', 'BOOL', 'W1.03', 'bool', { gen: { type: 'expr', expr: "state == 'Blocked'" } }),
  V('Sts_Splice', 'BOOL', 'W1.04', 'bool', { gen: { type: 'expr', expr: "state == 'FilmSplice'" } }),
  V('Sts_EStopOK', 'BOOL', 'W1.05', 'bool', { gen: { type: 'manual', value: true } }),
  V('Sts_GuardClosed', 'BOOL', 'W1.06', 'bool', { gen: { type: 'manual', value: true } }),
  V('Sts_FilmLow', 'BOOL', 'W1.07', 'bool'),
  V('Sts_HeatersAtTemp', 'BOOL', 'W1.08', 'bool', { gen: { type: 'manual', value: true } }),
  V('Cfg_RejectEnable', 'BOOL', 'W2.00', 'bool', { writable: true, gen: { type: 'manual', value: true }, description: 'Checkweigher reject gate enabled' }),

  /* status block D0.. (holding registers 0..) */
  V('FW_State', 'INT', 'D0', 'int16', { gen: { type: 'state', values: { Stopped: 0, Running: 1, Starved: 2, Blocked: 3, Jam: 4, RegFault: 4, FilmSplice: 5 }, default: 0 }, description: '0 Stopped, 1 Running, 2 Starved, 3 Blocked, 4 Faulted, 5 Film splice' }),
  V('FW_AlarmCode', 'UINT', 'D1', 'uint16', { description: 'Code of the highest-severity active alarm, 0 = none' }),
  V('FW_ActiveAlarms', 'UINT', 'D2', 'uint16'),
  V('FW_LastStopReason', 'INT', 'D3', 'int16', { description: '1 Stopped, 2 Starved, 3 Blocked, 4 Jam, 5 Registration, 6 Splice' }),
  R('FW_PackRate', 'D4', { unit: 'ppm', decimals: 1, range: { min: 0, max: 150 } }),
  R('FW_FilmSpeed', 'D6', { unit: 'm/min', decimals: 2, range: { min: 0, max: 45 }, gen: { type: 'expr', expr: 'FW_PackRate * SP_CutLength / 1000' } }),
  R('FW_JawTempTop', 'D8', { unit: 'degC', decimals: 2, range: { min: 0, max: 250 }, gen: { type: 'manual', value: 164 } }),
  R('FW_JawTempBottom', 'D10', { unit: 'degC', decimals: 2, range: { min: 0, max: 250 }, gen: { type: 'manual', value: 163 } }),
  R('FW_FinSealTemp', 'D12', { unit: 'degC', decimals: 2, range: { min: 0, max: 250 }, gen: { type: 'manual', value: 149 } }),
  R('FW_RollDiameter', 'D14', { unit: 'mm', decimals: 1, range: { min: 0, max: 450 }, gen: { type: 'manual', value: 330 } }),
  R('FW_RegError', 'D16', { unit: 'mm', decimals: 2, range: { min: -5, max: 5 }, gen: { type: 'walk', min: -3, max: 3, mean: 0, stepSigma: 0.08, revert: 0.08 }, description: 'Print registration error (eye mark vs cut)' }),
  R('CW_LastWeight', 'D18', { unit: 'g', decimals: 2, range: { min: 0, max: 100 }, gen: { type: 'manual', value: 45.5 } }),
  R('CW_AvgWeight', 'D20', { unit: 'g', decimals: 2, range: { min: 0, max: 100 }, gen: { type: 'manual', value: 45.5 } }),
  R('CW_StdDev', 'D22', { unit: 'g', decimals: 3, range: { min: 0, max: 10 } }),
  V('FW_TotalCount', 'UDINT', 'D24', 'uint32'),
  V('FW_GoodCount', 'UDINT', 'D26', 'uint32'),
  V('CW_RejectUnder', 'UDINT', 'D28', 'uint32'),
  V('CW_RejectOver', 'UDINT', 'D30', 'uint32'),
  V('FW_RejectSeal', 'UDINT', 'D32', 'uint32'),
  R('FW_OEE', 'D34', { unit: '%', decimals: 1, range: { min: 0, max: 100 } }),
  R('FW_Availability', 'D36', { unit: '%', decimals: 1, range: { min: 0, max: 100 } }),
  R('FW_Performance', 'D38', { unit: '%', decimals: 1, range: { min: 0, max: 100 } }),
  R('FW_Quality', 'D40', { unit: '%', decimals: 1, range: { min: 0, max: 100 } }),
  R('FW_MainAxisCurrent', 'D42', { unit: 'A', decimals: 2, range: { min: 0, max: 20 }, noise: { sigma: 0.05 }, gen: { type: 'expr', expr: "state == 'Running' ? 1.1 + FW_PackRate * 0.042 : 0.35" } }),
  V('FW_RunTimeS', 'UDINT', 'D44', 'uint32', { unit: 's' }),
  V('FW_AlarmWords', 'WORD', 'D46', 'uint16', { arrayLength: 4, generator: undefined, gen: { type: 'manual', value: 0 }, description: 'One bit per alarm (catalog bit)' }),
  V('FW_ConsecRejects', 'UINT', 'D50', 'uint16'),
  V('FW_EnergyTotal', 'LREAL', 'D52', 'float64', { unit: 'kWh', decimals: 3, gen: { type: 'manual', value: 18342.5 } }),
  R('FW_HeaterOutput', 'D60', { unit: '%', decimals: 1, arrayLength: 4, description: 'Heater PID outputs: top jaw, bottom jaw, fin seal L, fin seal R' }),

  /* setpoints D100.. (holding registers 100..) */
  R('SP_PackRate', 'D100', { unit: 'ppm', decimals: 1, writable: true, range: { min: 20, max: 150 }, gen: { type: 'manual', value: 110 } }),
  R('SP_JawTemp', 'D102', { unit: 'degC', decimals: 1, writable: true, range: { min: 120, max: 200 }, gen: { type: 'manual', value: 165 } }),
  R('SP_FinSealTemp', 'D104', { unit: 'degC', decimals: 1, writable: true, range: { min: 100, max: 190 }, gen: { type: 'manual', value: 150 } }),
  R('SP_CutLength', 'D106', { unit: 'mm', decimals: 1, writable: true, range: { min: 80, max: 300 }, gen: { type: 'manual', value: 160 } }),
  R('CW_TargetWeight', 'D108', { unit: 'g', decimals: 2, writable: true, range: { min: 10, max: 100 }, gen: { type: 'manual', value: 45 } }),
  R('CW_LowLimit', 'D110', { unit: 'g', decimals: 2, writable: true, range: { min: 5, max: 100 }, gen: { type: 'manual', value: 43.2 }, description: 'TU1-style lower reject limit' }),
  R('CW_HighLimit', 'D112', { unit: 'g', decimals: 2, writable: true, range: { min: 10, max: 120 }, gen: { type: 'manual', value: 48.5 } }),
  V('FW_RecipeNo', 'UINT', 'D114', 'uint16', { writable: true, range: { min: 1, max: 99 }, gen: { type: 'manual', value: 3 } }),
  V('FW_BatchNo', 'UDINT', 'D116', 'uint32', { writable: true, gen: { type: 'manual', value: 260451 } }),

  /* OPC UA only (no AT address) */
  V('FW_AlarmText', 'STRING', '', 'string', { maxLength: 80, description: 'Text of the highest-severity active alarm' }),
  V('FW_ProductName', 'STRING', '', 'string', { maxLength: 32, writable: true, gen: { type: 'manual', value: 'OAT-BAR 45G HONEY' } }),
  V('FW_ShiftStart', 'DATE_AND_TIME', '', 'datetime', { gen: { type: 'manual', value: 0 } }),
  V('FW_CycleTime', 'TIME', '', 'float64', { unit: 'ms', decimals: 1, gen: { type: 'expr', expr: 'FW_PackRate > 0 ? 60000 / FW_PackRate : 0' } }),
  V('FW_MachineId', 'STRING', '', 'string', { maxLength: 16, gen: { type: 'constant', value: 'HFFS-01' }, constantVar: true })
].map(t => { if (t.constantVar) { delete t.constantVar; t.address.constant = true; } if (t.generator === undefined) { delete t.generator; } return t; });

const ALARMS = [
  { id: 'ESTOP', code: '1', bit: 0, text: 'Emergency stop pressed', severity: 1000, category: 'safety' },
  { id: 'GUARD_OPEN', code: '2', bit: 1, text: 'Guard door open (jaw area)', severity: 900, category: 'safety' },
  { id: 'INFEED_JAM', code: '101', bit: 2, text: 'Product jam at infeed', severity: 800, category: 'equipment' },
  { id: 'REG_MARK_LOST', code: '102', bit: 3, text: 'Registration mark lost (print eye)', severity: 700, category: 'process' },
  { id: 'JAW_TEMP_LOW', code: '103', bit: 4, text: 'Seal jaw temperature low', severity: 600, category: 'process' },
  { id: 'CW_CONSEC_REJECTS', code: '104', bit: 5, text: 'Checkweigher: 5 consecutive rejects', severity: 700, category: 'quality' },
  { id: 'FILM_LOW', code: '201', bit: 6, text: 'Film reel low, splice soon', severity: 300, category: 'material' },
  { id: 'AIR_LOW', code: '203', bit: 7, text: 'Compressed air pressure low', severity: 400, category: 'utility' },
  { id: 'CTRL_MINOR', code: '901', bit: 14, text: 'Controller minor fault: EtherNet/IP tag data link timeout', severity: 300, category: 'minorFault' },
  { id: 'CTRL_MAJOR', code: '900', bit: 15, text: 'Controller major fault: user program execution error', severity: 1000, category: 'majorFault' }
];

const MODEL = {
  initial: 'Running',
  states: {
    Running: { dwellS: { min: 240, max: 900 }, next: { Starved: 4, Blocked: 3, Jam: 1, RegFault: 1 } },
    Starved: { dwellS: { min: 15, max: 90 }, next: { Running: 1 } },
    Blocked: { dwellS: { min: 20, max: 120 }, next: { Running: 1 } },
    Jam: { dwellS: { min: 60, max: 240 }, next: { Running: 1 }, alarm: 'INFEED_JAM' },
    RegFault: { dwellS: { min: 30, max: 120 }, next: { Running: 1 }, alarm: 'REG_MARK_LOST' },
    FilmSplice: { dwellS: { min: 60, max: 150 }, next: { Running: 1 } },
    Stopped: {}
  }
};

const SCENARIOS = [
  { id: 'estop', name: 'E-stop and restart', description: 'E-stop at the jaws; heaters go off; reset and start after 60 s.',
    steps: [{ atS: 0, action: 'alarm', id: 'ESTOP' }, { atS: 60, action: 'clearAlarm', id: 'ESTOP' }, { atS: 65, action: 'write', tag: 'Cmd_Reset', value: true }, { atS: 70, action: 'write', tag: 'Cmd_Start', value: true }] },
  { id: 'guard-door', name: 'Guard door opened', description: 'Operator opens the jaw guard for 45 s, then restarts.',
    steps: [{ atS: 0, action: 'alarm', id: 'GUARD_OPEN' }, { atS: 45, action: 'clearAlarm', id: 'GUARD_OPEN' }, { atS: 50, action: 'write', tag: 'Cmd_Start', value: true }] },
  { id: 'major-fault', name: 'Controller major fault', description: 'User program execution error: the program stops (Modbus silent, OPC UA DeviceStatus/ErrorStatus = MajorFault) for 2 minutes.',
    steps: [{ atS: 0, action: 'alarm', id: 'CTRL_MAJOR' }, { atS: 120, action: 'clearAlarm', id: 'CTRL_MAJOR' }] },
  { id: 'program-mode', name: 'PROGRAM mode (download)', description: 'An engineer switches the CPU to PROGRAM mode for 90 s.',
    steps: [{ atS: 0, action: 'stop' }, { atS: 90, action: 'run' }] },
  { id: 'network-drop', name: 'Ethernet cable pulled', description: '30 s comm loss on port 1.',
    steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'commLoss', durationS: 30 } }] },
  { id: 'slow-replies', name: 'Overloaded controller', description: 'Two minutes of 400 ± 200 ms replies (heavy tag data links).',
    steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 400, jitterMs: 200 }, durationS: 120 } }] },
  { id: 'jaw-cold', name: 'Heater contactor trips', description: 'Jaw setpoint drops to 130 °C for 3 minutes (seal temperature low).',
    steps: [{ atS: 0, action: 'write', tag: 'SP_JawTemp', value: 130 }, { atS: 180, action: 'write', tag: 'SP_JawTemp', value: 165 }] }
];

const PERSONAS = {
  'omron-nx102-9000': {
    title: 'Omron NX102-9000 flow wrapper (OPC UA + Modbus TCP)',
    description: 'NX1 CPU Unit NX102-9000, unit version 1.68: built-in OPC UA server on port 1 (Basic256Sha256 / Aes, user name login) and a Modbus TCP server program (D = holding registers, W = coils).',
    device: { name: 'FlowWrap1', description: 'HFFS flow wrapper + checkweigher, Line 4', identity: { model: 'NX102-9000', unitVersion: '1.68', serial: '2C7F4A1B', ip: '192.168.250.1', project: 'FW1_HFFS_v3.2' } },
    settings: { family: 'NX102', opcua: true, modbus: true, dmWords: 32768, wrWords: 512, maxSessions: 5, maxSubscriptions: 100, maxMonitoredItems: 2000, maxConnections: 4 }
  },
  'omron-nj501-1500': {
    title: 'Omron NJ501-1500 flow wrapper (OPC UA + Modbus TCP)',
    description: 'NJ-series CPU Unit NJ501-1500, unit version 1.67: built-in OPC UA server and a Modbus TCP server program.',
    device: { name: 'FlowWrap2', description: 'HFFS flow wrapper + checkweigher, Line 5', identity: { model: 'NJ501-1500', unitVersion: '1.67', serial: '1A93D07E', ip: '192.168.250.1', project: 'FW2_HFFS_v3.2' } },
    settings: { family: 'NJ501', opcua: true, modbus: true, dmWords: 32768, wrWords: 512, maxSessions: 5, maxSubscriptions: 100, maxMonitoredItems: 2000, maxConnections: 4 }
  },
  'omron-nx1p2-9024dt': {
    title: 'Omron NX1P2-9024DT flow wrapper (Modbus TCP only)',
    description: 'NX1P2 CPU Unit, unit version 1.64: no OPC UA server; a Modbus TCP server program on the socket instructions. DM Area D0-D15999.',
    device: { name: 'FlowWrap3', description: 'HFFS flow wrapper + checkweigher, Line 6', identity: { model: 'NX1P2-9024DT', unitVersion: '1.64', serial: '3B21C9F0', ip: '192.168.250.1', project: 'FW3_HFFS_v3.2' } },
    settings: { family: 'NX1P2', opcua: false, modbus: true, dmWords: 16000, wrWords: 512, maxConnections: 4 }
  },
  'omron-cp2e-n30dt': {
    title: 'Omron CP2E-N30DT-D flow wrapper (Modbus TCP server FB)',
    description: 'CP2E N-type CPU Unit with Omron\'s Modbus TCP Server function block on socket services: Work Area and DM Area over Modbus: coils W0.00-W127.15, holding registers D0-D14999 (FC 01/03/06/0F/10), three socket ports.',
    device: { name: 'FLOWWRAP4', description: 'HFFS flow wrapper + checkweigher, Line 7', identity: { model: 'CP2E-N30DT-D', unitVersion: '', serial: '4D07E2A8', ip: '192.168.250.1', project: 'FW4_CP2E_v1.4' } },
    settings: { family: 'CP2E', opcua: false, modbus: true, dmWords: 16384, wrWords: 128, maxConnections: 3, serverFb: 'CP2E003' }
  }
};

const OPCUA_USERS = [
  /* simulator test credentials (Sysmac rules: name 4-32 alphanumerics, password 8-32); change them in Protocol settings */
  { name: 'fuuzgw', password: 'PlantSim2026', role: 'Operator' },
  { name: 'viewer', password: 'ViewOnly2026', role: 'Observer' }
];

for (const [id, p] of Object.entries(PERSONAS)) {
  const opcuaOn = p.settings.opcua;
  const preset = {
    title: p.title,
    description: p.description,
    device: { ...p.device, updateMs: 500, timeFactor: 1, seed: '20261201', run: 'run' },
    settings: {
      ...p.settings,
      ...(opcuaOn ? { securityPolicies: ['Basic256Sha256', 'Aes128Sha256RsaOaep', 'Aes256Sha256RsaPss'], securityModes: ['Sign', 'SignAndEncrypt'], anonymous: false, anonymousRole: 'Observer', users: OPCUA_USERS, clientCertificates: 'auto', expandArrays: true } : {}),
      unitIdPolicy: 'any', unitId: 1, inputTables: 'none', whenStopped: 'silent'
    },
    model: MODEL,
    groups: [],
    tags: TAGS,
    alarms: ALARMS,
    scenarios: SCENARIOS,
    randomFaults: [
      { target: 'device', type: 'latency', params: { ms: 250, jitterMs: 100 }, mtbfS: 7200, durationS: { min: 30, max: 90 }, enabled: false },
      { target: 'FW_JawTempTop', type: 'quality', params: { quality: 'bad' }, mtbfS: 14400, durationS: { min: 20, max: 60 }, enabled: false }
    ]
  };
  fs.writeFileSync(new URL(`../presets/${id}.json`, import.meta.url), JSON.stringify(preset, null, 2) + '\n');
  console.log(`presets/${id}.json: ${TAGS.length} variables`);
}
