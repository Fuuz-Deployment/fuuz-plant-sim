/*
 * devices.mjs: the dashboard layout for each simulator device. Pure data: page.js renders it.
 *
 * Common fields
 *   device, gateway, driverType, driver, subType   build the subscription binding key
 *   package, module, screen, route                  where the dashboard lives (see build.mjs)
 *   subs     every subscription key -> { label, unit, dp, map }   (the "All subscriptions" table)
 *   sections [{ title, cols: g2|g3|g4, widgets: [...] }]
 *   derive   { subKey: [{ key, i | bit | float, signed, scale, map }] }   values pulled out of register blocks
 * Widgets: gauge {key,min,max,unit,dp,bands:[[from,color]]} · kpi/counter {key,unit,dp} · state {key,map}
 *          lamp {key,on,off,color} · text {key} · trend {label,series:[{key,label,color,step}],span,min,max,h}
 *          bits {key,names,alarm} · uns · sparkplug {by: type|node}
 */
const G = 'plant-sim-gateway';
/* MUI palette, as the platform's React screens use */
const GREEN = '#2e7d32', AMBER = '#ed6c02', RED = '#d32f2f', BLUE = '#0288d1', GREY = '#757575', PURPLE = '#3949ab', TEAL = '#00897b';

/* PackML StateCurrent (ISA-TR88.00.02) */
const PACKML = { 1: ['Clearing', BLUE], 2: ['Stopped', GREY], 3: ['Starting', BLUE], 4: ['Idle', AMBER], 5: ['Suspended', AMBER], 6: ['Execute', GREEN], 7: ['Stopping', BLUE],
  8: ['Aborting', RED], 9: ['Aborted', RED], 10: ['Holding', AMBER], 11: ['Held', AMBER], 12: ['Unholding', BLUE], 13: ['Suspending', AMBER], 14: ['Unsuspending', BLUE],
  15: ['Resetting', BLUE], 16: ['Completing', BLUE], 17: ['Complete', TEAL] };
const BOOL = { true: ['On', GREEN], false: ['Off', GREY], 1: ['On', GREEN], 0: ['Off', GREY] };
const TEXTSTATE = { Running: ['Running', GREEN], Idle: ['Idle', AMBER], Stopped: ['Stopped', GREY], Down: ['Down', RED], Faulted: ['Faulted', RED], Setup: ['Setup', BLUE], Changeover: ['Changeover', BLUE],
  Released: ['Released', BLUE], AllowedToStart: ['Allowed to start', BLUE], Waiting: ['Waiting', GREY], Ready: ['Ready', BLUE], Suspended: ['Suspended', AMBER], Aborted: ['Aborted', RED], Closed: ['Closed', GREY], Ended: ['Ended', TEAL], Forecast: ['Forecast', GREY], Complete: ['Complete', TEAL], Completed: ['Completed', TEAL], Held: ['Held', AMBER], Planned: ['Planned', GREY], Starved: ['Starved', AMBER], Blocked: ['Blocked', AMBER] };

export const DEVICES = [
  {
    package: 'simsFoodPlant', module: 'simsFoodPlant', screenId: 'plantSimFoodPlantDashboard', device: 'simsFoodPlantOpcua', gateway: G, driverType: 'opcua', driver: 'opcuaClient', subType: 'nodeValues',
    screen: 'Plant Sim Food Plant Dashboard', route: 'Food Plant Dashboard', icon: 'opcua',
    title: 'ACME Detroit Dairy · Food Plant', subtitle: 'OPC UA server · receiving, HTST pasteurising, CIP, filling and cold storage',
    chips: ['OPC UA', 'opcuaClient', 'ISA-95 namespace', '11 nodes'],
    subs: {
      RCV_MilkTemp: { label: 'Raw milk temperature', unit: '°C', dp: 2 }, SILO1_Level: { label: 'Silo 1 level', unit: '%', dp: 1 },
      HTST_ForwardFlow: { label: 'HTST forward flow', map: BOOL }, HTST_Divert: { label: 'HTST divert valve', map: BOOL },
      CIP_PhaseHold: { label: 'CIP phase hold', unit: 's' }, CIP_ReturnConductivity: { label: 'CIP return conductivity', unit: 'mS/cm', dp: 2 },
      Filler_StateCurrent: { label: 'Filler state (PackML)', map: PACKML }, Filler_ProdProcessedCount: { label: 'Bottles filled', unit: 'btl' },
      CW_ActualWeight: { label: 'Checkweigher actual weight', unit: 'g', dp: 1 }, MD_RejectCount: { label: 'Metal detector rejects' },
      COLD_RoomTemp: { label: 'Cold room temperature', unit: '°C', dp: 2 }
    },
    sections: [
      { title: 'Process', cols: 'g4', widgets: [
        { type: 'gauge', key: 'RCV_MilkTemp', label: 'Raw milk temperature', unit: '°C', min: 0, max: 10, dp: 2, bands: [[0, TEAL], [5, AMBER], [7, RED]] },
        { type: 'gauge', key: 'SILO1_Level', label: 'Silo 1 level', unit: '%', min: 0, max: 100, dp: 1, bands: [[0, RED], [15, TEAL], [90, AMBER]] },
        { type: 'gauge', key: 'CIP_ReturnConductivity', label: 'CIP return conductivity', unit: 'mS/cm', min: -1, max: 5, dp: 2 },
        { type: 'gauge', key: 'COLD_RoomTemp', label: 'Cold room', unit: '°C', min: -2, max: 10, dp: 2, bands: [[-2, TEAL], [4.5, AMBER], [6, RED]] } ] },
      { title: 'Packaging line FILL1', cols: 'g4', widgets: [
        { type: 'state', key: 'Filler_StateCurrent', label: 'Filler state', map: PACKML },
        { type: 'counter', key: 'Filler_ProdProcessedCount', label: 'Bottles filled', unit: 'btl' },
        { type: 'kpi', key: 'CW_ActualWeight', label: 'Checkweigher', unit: 'g', dp: 1 },
        { type: 'counter', key: 'MD_RejectCount', label: 'Metal detector rejects' } ] },
      { title: 'Pasteuriser and CIP', cols: 'g4', widgets: [
        { type: 'lamp', key: 'HTST_ForwardFlow', label: 'HTST forward flow', on: 'Forward flow', off: 'No flow', color: GREEN },
        { type: 'lamp', key: 'HTST_Divert', label: 'HTST divert valve', on: 'Diverting', off: 'Closed', color: RED },
        { type: 'kpi', key: 'CIP_PhaseHold', label: 'CIP phase hold', unit: 's' },
        { type: 'kpi', key: 'SILO1_Level', label: 'Silo 1 level', unit: '%', dp: 1 } ] },
      { title: 'Trends', cols: 'g2', widgets: [
        { type: 'trend', label: 'Temperatures', unit: '°C', series: [{ key: 'RCV_MilkTemp', label: 'Raw milk', color: TEAL }, { key: 'COLD_RoomTemp', label: 'Cold room', color: BLUE }] },
        { type: 'trend', label: 'Checkweigher', unit: 'g', series: [{ key: 'CW_ActualWeight', label: 'Actual weight', color: PURPLE }] },
        { type: 'trend', label: 'Filler output', series: [{ key: 'Filler_ProdProcessedCount', label: 'Bottles filled', color: TEAL }] },
        { type: 'trend', label: 'Silo 1 and CIP', series: [{ key: 'SILO1_Level', label: 'Silo level %', color: AMBER }, { key: 'CIP_ReturnConductivity', label: 'CIP conductivity', color: PURPLE }] } ] },
      { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'OPC UA namespace (ISA-95)', subtitle: 'Enterprise ACME / site Detroit: area / line / unit / node', source: 'subs', sep: '/', depth: 3 }] }
    ]
  },
  {
    package: 'simsMes', module: 'simsMes', screenId: 'plantSimMesDashboard', device: 'simsMesOpcua', gateway: G, driverType: 'opcua', driver: 'opcuaClient', subType: 'nodeValues',
    screen: 'Plant Sim MES Dashboard', route: 'MES Dashboard', icon: 'mes',
    title: 'On-premise MES', subtitle: 'OPC UA server · system info, work centers, job orders and shift',
    chips: ['OPC UA', 'opcuaClient', 'MES', '12 nodes'],
    subs: {
      Info_DatabaseOnline: { label: 'Database online', map: BOOL }, Info_JobOrderCount: { label: 'Open job orders' }, Info_MesTime: { label: 'MES time' },
      Shift_Name: { label: 'Shift' }, Job01_State: { label: 'Job slot 1 state', map: TEXTSTATE }, Job01_WorkCenter: { label: 'Job slot 1 work center' },
      MIX01_State: { label: 'WC-MIX01 state', map: TEXTSTATE }, MIX01_OEE: { label: 'WC-MIX01 OEE', unit: '%', dp: 1 }, MIX01_QtyGood: { label: 'WC-MIX01 good' }, MIX01_QtyScrap: { label: 'WC-MIX01 scrap' },
      FILL01_OEE: { label: 'WC-FILL01 OEE', unit: '%', dp: 1 }, FILL01_QtyGood: { label: 'WC-FILL01 good' }
    },
    sections: [
      { title: 'MES system', cols: 'g4', widgets: [
        { type: 'lamp', key: 'Info_DatabaseOnline', label: 'Database', on: 'Online', off: 'Offline', color: GREEN },
        { type: 'text', key: 'Shift_Name', label: 'Shift' },
        { type: 'kpi', key: 'Info_JobOrderCount', label: 'Open job orders' },
        { type: 'text', key: 'Info_MesTime', label: 'MES time' } ] },
      { title: 'Work centers', cols: 'g4', widgets: [
        { type: 'gauge', key: 'MIX01_OEE', label: 'WC-MIX01 OEE', unit: '%', min: 0, max: 100, dp: 1, bands: [[0, RED], [60, AMBER], [80, TEAL]] },
        { type: 'gauge', key: 'FILL01_OEE', label: 'WC-FILL01 OEE', unit: '%', min: 0, max: 100, dp: 1, bands: [[0, RED], [60, AMBER], [80, TEAL]] },
        { type: 'state', key: 'MIX01_State', label: 'WC-MIX01 state', map: TEXTSTATE },
        { type: 'state', key: 'Job01_State', label: 'Job slot 1', map: TEXTSTATE } ] },
      { title: 'Production', cols: 'g4', widgets: [
        { type: 'counter', key: 'MIX01_QtyGood', label: 'WC-MIX01 good' }, { type: 'counter', key: 'MIX01_QtyScrap', label: 'WC-MIX01 scrap' },
        { type: 'counter', key: 'FILL01_QtyGood', label: 'WC-FILL01 good' }, { type: 'text', key: 'Job01_WorkCenter', label: 'Job slot 1 work center' } ] },
      { title: 'Trends', cols: 'g2', widgets: [
        { type: 'trend', label: 'OEE', unit: '%', series: [{ key: 'MIX01_OEE', label: 'WC-MIX01', color: TEAL }, { key: 'FILL01_OEE', label: 'WC-FILL01', color: PURPLE }] },
        { type: 'trend', label: 'Good quantity', series: [{ key: 'MIX01_QtyGood', label: 'WC-MIX01', color: TEAL }, { key: 'FILL01_QtyGood', label: 'WC-FILL01', color: PURPLE }, { key: 'MIX01_QtyScrap', label: 'WC-MIX01 scrap', color: RED }] } ] },
      { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'MES namespace', subtitle: 'MES / folder / object / node', source: 'subs', sep: '/', depth: 2 }] }
    ]
  },
  {
    package: 'simsLogix', module: 'simsLogix', screenId: 'plantSimControlLogixDashboard', device: 'simsLogixL83e', gateway: G, driverType: 'plc', driver: 'ethernetIpPlc', subType: 'tagValues',
    screen: 'Plant Sim ControlLogix Dashboard', route: 'ControlLogix Dashboard', icon: 'plc',
    title: 'Packaging Line · ControlLogix 1756-L83E', subtitle: 'EtherNet/IP CIP · Logix tags read by the gateway every second',
    chips: ['EtherNet/IP', 'ethernetIpPlc', 'Slot 0', '8 tags'],
    subs: {
      Line_Speed: { label: 'Line.Speed', unit: 'ppm', dp: 1 }, Line_SpeedSP: { label: 'Line.SpeedSP', unit: 'ppm', dp: 1 }, Line_GoodCount: { label: 'Line.GoodCount' },
      Line_State: { label: 'Line.State' }, Line_StateText: { label: 'Line.StateText', map: TEXTSTATE }, Recipe_Name: { label: 'Recipe.Name' },
      AlarmCode: { label: 'AlarmCode', map: { 0: ['No alarm', GREEN] } }, HMI_Start: { label: 'HMI_Start', map: BOOL }
    },
    sections: [
      { title: 'Line', cols: 'g4', widgets: [
        { type: 'gauge', key: 'Line_Speed', label: 'Line speed', unit: 'ppm', min: 0, max: 300, dp: 1, bands: [[0, AMBER], [200, TEAL]] },
        { type: 'state', key: 'Line_StateText', label: 'Line state', map: TEXTSTATE },
        { type: 'counter', key: 'Line_GoodCount', label: 'Good count' },
        { type: 'text', key: 'Recipe_Name', label: 'Recipe' } ] },
      { title: 'Control', cols: 'g4', widgets: [
        { type: 'kpi', key: 'Line_SpeedSP', label: 'Speed setpoint', unit: 'ppm', dp: 1 },
        { type: 'kpi', key: 'Line_State', label: 'Line.State (DINT)' },
        { type: 'state', key: 'AlarmCode', label: 'Active alarm', map: { 0: ['No alarm', GREEN] } },
        { type: 'lamp', key: 'HMI_Start', label: 'HMI start', on: 'Start requested', off: 'Idle', color: BLUE } ] },
      { title: 'Trends', cols: 'g2', widgets: [
        { type: 'trend', label: 'Speed vs setpoint', unit: 'ppm', series: [{ key: 'Line_Speed', label: 'Speed', color: TEAL }, { key: 'Line_SpeedSP', label: 'Setpoint', color: PURPLE, step: true }] },
        { type: 'trend', label: 'Good count', series: [{ key: 'Line_GoodCount', label: 'Line.GoodCount', color: TEAL }] } ] },
      { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'Controller tags', subtitle: 'Logix tag structure: UDT / member', source: 'subs', sep: '.', depth: 2 }] }
    ]
  },
  {
    package: 'simsRobot', module: 'simsRobot', screenId: 'plantSimFanucRobotDashboard', device: 'simsRobotModbus', gateway: G, driverType: 'modbus', driver: 'modbusTCP', subType: 'modbusValues',
    screen: 'Plant Sim FANUC Robot Dashboard', route: 'FANUC Robot Dashboard', icon: 'robot',
    title: 'FANUC R-30iB Plus · Pick and Place', subtitle: 'Modbus TCP (SNPX) · UOP signals, numeric registers, group inputs and the active alarm',
    chips: ['Modbus TCP', 'modbusTCP', 'SNPX', '6 blocks'],
    subs: {
      R_int: { label: 'R[1..10] int16', note: 'Holding 0+10' }, R_float: { label: 'R[1..10] float32', note: 'Holding 100+20' }, GI: { label: 'GI[1..4]', note: 'Input 0+4' },
      UO: { label: 'UO[1..20] robot status', note: 'Discrete 21000+20' }, UI: { label: 'UI[1..18] remote inputs', note: 'Discrete 20000+18' }, ALM1: { label: 'ALM[1] active alarm', note: 'Holding 3000+20' },
      cycleCount: { label: 'Cycle count (R[1])' }, cycleTimeMs: { label: 'Last cycle time (R[2])', unit: 'ms' }, goodParts: { label: 'Good parts (R[3])' }, rejectParts: { label: 'Rejected parts (R[4])' },
      partType: { label: 'Requested part type (R[5])' }, speedPct: { label: 'Speed override (R[10])', unit: '%' }, almSeverity: { label: 'Alarm severity' }
    },
    derive: {
      R_int: [{ key: 'cycleCount', i: 0 }, { key: 'cycleTimeMs', i: 1 }, { key: 'goodParts', i: 2 }, { key: 'rejectParts', i: 3 }, { key: 'partType', i: 4 }, { key: 'speedPct', i: 9 }],
      ALM1: [{ key: 'almSeverity', i: 4, noneIf: [0, 1], none: 'NONE', map: { 128: 'NONE', 0: 'WARN', 2: 'PAUSE.L', 34: 'PAUSE.G', 6: 'STOP.L', 38: 'STOP.G', 54: 'SERVO', 11: 'ABORT.L', 43: 'ABORT.G', 58: 'SERVO2', 123: 'SYSTEM' } }]
    },
    sections: [
      { title: 'Cycle', cols: 'g4', widgets: [
        { type: 'gauge', key: 'cycleTimeMs', label: 'Last cycle time', unit: 'ms', min: 0, max: 12000, dp: 0, bands: [[0, TEAL], [9000, AMBER], [11000, RED]] },
        { type: 'counter', key: 'cycleCount', label: 'Cycle count' },
        { type: 'counter', key: 'goodParts', label: 'Good parts' },
        { type: 'counter', key: 'rejectParts', label: 'Rejected parts' } ] },
      { title: 'Robot', cols: 'g4', widgets: [
        { type: 'gauge', key: 'speedPct', label: 'Speed override', unit: '%', min: 0, max: 100, dp: 0 },
        { type: 'kpi', key: 'partType', label: 'Requested part type' },
        { type: 'state', key: 'almSeverity', label: 'Active alarm severity', map: { NONE: ['No alarm', GREEN], WARN: ['Warning', AMBER], 'PAUSE.L': ['Pause', AMBER], 'PAUSE.G': ['Pause', AMBER], 'STOP.L': ['Stop', RED], 'STOP.G': ['Stop', RED], SERVO: ['Servo', RED], 'ABORT.L': ['Abort', RED], 'ABORT.G': ['Abort', RED], SERVO2: ['Servo', RED], SYSTEM: ['System', RED], 0: ['No alarm', GREEN] } } ] },
      { title: 'UOP signals', cols: 'g2', widgets: [
        { type: 'bits', key: 'UO', label: 'UO robot outputs', names: ['CMDENBL', 'SYSRDY', 'PROGRUN', 'PAUSED', 'HELD', 'FAULT', 'ATPERCH', 'TPENBL', 'BATALM', 'BUSY', 'SNO1', 'SNO2', 'SNO3', 'SNO4', 'SNO5', 'SNO6', 'SNO7', 'SNO8', 'SNACK', 'RSV'], alarm: ['FAULT', 'BATALM', 'HELD'] },
        { type: 'bits', key: 'UI', label: 'UI remote inputs', names: ['IMSTP', 'HOLD', 'SFSPD', 'CSTOPI', 'RESET', 'START', 'HOME', 'ENBL', 'PNS1', 'PNS2', 'PNS3', 'PNS4', 'PNS5', 'PNS6', 'PNS7', 'PNS8', 'PNSTROBE', 'PROD_START'] } ] },
      { title: 'Trends', cols: 'g2', widgets: [
        { type: 'trend', label: 'Cycle time', unit: 'ms', series: [{ key: 'cycleTimeMs', label: 'Last cycle time', color: TEAL, step: true }] },
        { type: 'trend', label: 'Parts', series: [{ key: 'goodParts', label: 'Good', color: TEAL }, { key: 'rejectParts', label: 'Rejected', color: RED }] } ] },
      { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'Robot controller', subtitle: 'Decoded registers and UOP signals', source: 'items', depth: 1,
        items: [{ path: 'Numeric registers/R[1] Cycle count', key: 'cycleCount' }, { path: 'Numeric registers/R[2] Last cycle time', key: 'cycleTimeMs' }, { path: 'Numeric registers/R[3] Good parts', key: 'goodParts' },
          { path: 'Numeric registers/R[4] Rejected parts', key: 'rejectParts' }, { path: 'Numeric registers/R[5] Requested part type', key: 'partType' }, { path: 'Numeric registers/R[10] Speed override', key: 'speedPct' },
          { path: 'Alarm/ALM[1] Severity', key: 'almSeverity' }, { path: 'Raw blocks/R[1..10] int16', key: 'R_int' }, { path: 'Raw blocks/R[1..10] float32', key: 'R_float' }, { path: 'Raw blocks/GI[1..4]', key: 'GI' }, { path: 'Raw blocks/ALM[1] record', key: 'ALM1' }],
        bits: [{ path: 'UOP outputs (UO)', key: 'UO', names: ['CMDENBL', 'SYSRDY', 'PROGRUN', 'PAUSED', 'HELD', 'FAULT', 'ATPERCH', 'TPENBL', 'BATALM', 'BUSY', 'SNO1', 'SNO2', 'SNO3', 'SNO4', 'SNO5', 'SNO6', 'SNO7', 'SNO8', 'SNACK', 'RSV'], alarm: ['FAULT', 'BATALM', 'HELD'] },
          { path: 'UOP inputs (UI)', key: 'UI', names: ['IMSTP', 'HOLD', 'SFSPD', 'CSTOPI', 'RESET', 'START', 'HOME', 'ENBL', 'PNS1', 'PNS2', 'PNS3', 'PNS4', 'PNS5', 'PNS6', 'PNS7', 'PNS8', 'PNSTROBE', 'PROD_START'] }] }] }
    ]
  },
  {
    package: 'simsMqtt', module: 'simsMqtt', screenId: 'plantSimMqttFactoryDashboard', device: 'simsMqttFactory', gateway: G, driverType: 'mqtt', driver: 'mqttClient', subType: 'mqttTopics', kind: 'mqtt',
    screen: 'Plant Sim MQTT Factory Dashboard', route: 'MQTT Factory Dashboard', icon: 'mqtt',
    title: 'ACME Detroit · MQTT Factory', subtitle: 'MQTT broker · Unified Namespace JSON and Sparkplug B from 10 devices',
    chips: ['MQTT', 'mqttClient', 'UNS', 'Sparkplug B'],
    uns: { key: 'uns', prefix: 'acme/detroit' }, sparkplug: { key: 'sparkplug' },
    subs: { uns: { label: 'UNS acme/detroit/#', note: 'JSON, every metric of every device' }, sparkplug: { label: 'Sparkplug B spBv1.0/#', note: 'protobuf, passed as base64' } },
    sections: [
      { title: 'Sparkplug B', cols: 'g2', widgets: [
        { type: 'sparkplug', label: 'Messages by type', by: 'type' },
        { type: 'sparkplug', label: 'Messages by edge node / device', by: 'node' } ] },
      { title: 'Throughput', cols: 'g1', widgets: [{ type: 'trend', label: 'Messages per second (both subscriptions)', h: 160, series: [{ key: '__rate', label: 'msg/s', color: TEAL }] }] },
      { title: 'Unified Namespace', cols: 'g1', widgets: [{ type: 'uns', label: 'Devices (latest values)', max: 8 }] },
      { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'Unified Namespace', subtitle: 'acme / detroit: area / device / metric', source: 'uns', depth: 1 }] }
    ]
  }
];

/* MTConnect CNCs (package simsMtconnect, apps/mtconnect-cnc/fuuz): Fuuz has no MTConnect driver, so the edge flow
   polls each agent and posts a shaped snapshot to the HTTP Server device's subscription for that machine. The
   dashboard streams that one subscription (streamDevice + subKey) and reports the CNC's own HTTP device health. */
const EXEC = { ACTIVE: ['Active', GREEN], READY: ['Ready', BLUE], INTERRUPTED: ['Interrupted', AMBER], FEED_HOLD: ['Feed hold', AMBER], STOPPED: ['Stopped', GREY],
  OPTIONAL_STOP: ['Optional stop', AMBER], PROGRAM_STOPPED: ['Program stopped', GREY], PROGRAM_COMPLETED: ['Program completed', TEAL], WAIT: ['Wait', AMBER], UNAVAILABLE: ['Unavailable', RED] };
const AVAIL = { AVAILABLE: ['Available', GREEN], UNAVAILABLE: ['Unavailable', RED] };
const ESTOP = { ARMED: ['Armed (OK)', GREEN], TRIGGERED: ['Triggered', RED], UNAVAILABLE: ['Unavailable', GREY] };
const LOAD = [[0, TEAL], [80, AMBER], [100, RED]];
function mtc(key, deviceId, screenId, screen, route, title, subtitle, chips, gauges, trends, extra) {
  return {
    package: 'simsMtconnect', module: 'simsMtconnect', screenId, routeId: deviceId + 'Dashboard', device: deviceId, streamDevice: 'simsMtcIngestServer', subKey: key, gateway: G,
    driverType: 'server', driver: 'HTTPServer', subType: 'httpEndpoint', kind: 'mtc', screen, route, icon: 'cnc', title, subtitle, chips,
    subs: { execution: { label: 'Execution', map: EXEC }, availability: { label: 'Availability', map: AVAIL }, controllerMode: { label: 'Controller mode' },
      emergencyStop: { label: 'Emergency stop', map: ESTOP }, program: { label: 'Program' }, partCount: { label: 'Part count' } },
    sections: [
      { title: 'Machine', cols: 'g4', widgets: [
        { type: 'state', key: 'execution', label: 'Execution', map: EXEC }, { type: 'state', key: 'availability', label: 'Availability', map: AVAIL },
        { type: 'state', key: 'emergencyStop', label: 'Emergency stop', map: ESTOP }, { type: 'counter', key: 'partCount', label: 'Part count' }] },
      { title: 'Program and alarms', cols: 'g3', widgets: [
        { type: 'text', key: 'program', label: 'Program' }, { type: 'text', key: 'controllerMode', label: 'Controller mode' }, { type: 'conditions', key: 'conditions', label: 'Active conditions' }, ...extra] },
      { title: 'Spindle and axes', cols: 'g4', widgets: gauges },
      { title: 'Trends', cols: 'g2', widgets: trends },
      { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'MTConnect device model', subtitle: 'Category / component / data item, from the agent', source: 'mtc', depth: 1 }] }
    ]
  };
}
const HAAS = (max) => [
  { type: 'gauge', key: 'v:SpindleSpeed', label: 'Spindle speed', unit: 'rpm', min: 0, max, dp: 0 }, { type: 'gauge', key: 'v:SpindleSpeedOverride', label: 'Spindle override', unit: '%', min: 0, max: 200, dp: 0 },
  { type: 'gauge', key: 'v:FeedrateOverride', label: 'Feed override', unit: '%', min: 0, max: 200, dp: 0 }, { type: 'kpi', key: 'v:ThisCycle', label: 'This cycle', unit: 's' }];
const HAAS_TRENDS = [
  { type: 'trend', label: 'Spindle', series: [{ key: 'v:SpindleSpeed', label: 'Speed rpm', color: TEAL }] },
  { type: 'trend', label: 'Cycle time', unit: 's', series: [{ key: 'v:ThisCycle', label: 'This cycle', color: PURPLE }, { key: 'v:LastCycle', label: 'Last cycle', color: AMBER, step: true }] },
  { type: 'trend', label: 'Feedrate', series: [{ key: 'v:MaxFeedrate', label: 'Feedrate', color: AMBER }] },
  { type: 'trend', label: 'Parts (M30 counter)', series: [{ key: 'v:M30Counter1', label: 'M30 #1', color: TEAL }] }];
DEVICES.push(
  mtc('cnc-fanuc-lathe', 'simsMtcFanucLathe', 'plantSimFanucLatheDashboard', 'Plant Sim FANUC Lathe Dashboard', 'FANUC Lathe Dashboard', 'FANUC 0i-TF · CNC Lathe',
    'MTConnect agent · polled by the gateway edge flow every 5 s', ['MTConnect', 'HTTP poll', 'FANUC 0i-TF', '2-axis lathe'],
    [{ type: 'gauge', key: 'v:S1speed', label: 'Spindle speed', unit: 'rpm', min: 0, max: 4000, dp: 0 }, { type: 'gauge', key: 'v:S1load', label: 'Spindle load', unit: '%', min: 0, max: 120, dp: 0, bands: LOAD },
      { type: 'gauge', key: 'v:Xload', label: 'X axis load', unit: '%', min: 0, max: 120, dp: 0, bands: LOAD }, { type: 'gauge', key: 'v:Zload', label: 'Z axis load', unit: '%', min: 0, max: 120, dp: 0, bands: LOAD }],
    [{ type: 'trend', label: 'Spindle', series: [{ key: 'v:S1speed', label: 'Speed rpm', color: TEAL }] },
      { type: 'trend', label: 'Loads', unit: '%', series: [{ key: 'v:S1load', label: 'Spindle', color: PURPLE }, { key: 'v:Xload', label: 'X', color: AMBER }, { key: 'v:Zload', label: 'Z', color: BLUE }] },
      { type: 'trend', label: 'Axis position', unit: 'mm', series: [{ key: 'v:Xact', label: 'X', color: TEAL }, { key: 'v:Zact', label: 'Z', color: PURPLE }] },
      { type: 'trend', label: 'Feedrate', series: [{ key: 'v:path_feedrate', label: 'Path feedrate', color: AMBER }] }],
    [{ type: 'kpi', key: 'v:tool_id', label: 'Tool' }, { type: 'kpi', key: 'v:coolant_level', label: 'Coolant level', unit: '%' }, { type: 'text', key: 'v:program_comment', label: 'Program comment' }]),
  mtc('cnc-haas-vf2', 'simsMtcHaasVf2', 'plantSimHaasVf2Dashboard', 'Plant Sim Haas VF-2 Dashboard', 'Haas VF-2 Dashboard', 'Haas VF-2 · Vertical Machining Center',
    'MTConnect agent (Haas NGC) · polled by the gateway edge flow every 5 s', ['MTConnect', 'HTTP poll', 'Haas NGC', '3-axis VMC'], HAAS(8100), HAAS_TRENDS,
    [{ type: 'kpi', key: 'v:ToolNumber', label: 'Tool' }, { type: 'text', key: 'v:WorkMaterial', label: 'Material' }, { type: 'text', key: 'v:EventLog', label: 'Last event' }]),
  mtc('cnc-haas-st20', 'simsMtcHaasSt20', 'plantSimHaasSt20Dashboard', 'Plant Sim Haas ST-20 Dashboard', 'Haas ST-20 Dashboard', 'Haas ST-20 · CNC Lathe',
    'MTConnect agent (Haas NGC) · polled by the gateway edge flow every 5 s', ['MTConnect', 'HTTP poll', 'Haas NGC', 'Turning center'], HAAS(4000), HAAS_TRENDS,
    [{ type: 'kpi', key: 'v:ToolNumberLathe', label: 'Tool' }, { type: 'text', key: 'v:WorkMaterial', label: 'Material' }, { type: 'text', key: 'v:EventLog', label: 'Last event' }]),
  mtc('cnc-mori-nhx5000', 'simsMtcMoriNhx5000', 'plantSimMoriNhx5000Dashboard', 'Plant Sim Mori NHX 5000 Dashboard', 'Mori NHX 5000 Dashboard', 'DMG MORI NHX 5000 · Horizontal Machining Center',
    'MTConnect agent (MAPPS) · polled by the gateway edge flow every 5 s', ['MTConnect', 'HTTP poll', 'DMG MORI MAPPS', '4-axis HMC'],
    [{ type: 'gauge', key: 'v:DMGC5speed', label: 'Spindle speed', unit: 'rpm', min: 0, max: 14000, dp: 0 }, { type: 'gauge', key: 'v:DMGC5load', label: 'Spindle load', unit: '%', min: 0, max: 120, dp: 0, bands: LOAD },
      { type: 'gauge', key: 'v:DMGXload', label: 'X axis load', unit: '%', min: 0, max: 120, dp: 0, bands: LOAD }, { type: 'gauge', key: 'v:DMGZload', label: 'Z axis load', unit: '%', min: 0, max: 120, dp: 0, bands: LOAD }],
    [{ type: 'trend', label: 'Spindle', series: [{ key: 'v:DMGC5speed', label: 'Speed rpm', color: TEAL }] },
      { type: 'trend', label: 'Loads', unit: '%', series: [{ key: 'v:DMGC5load', label: 'Spindle', color: PURPLE }, { key: 'v:DMGXload', label: 'X', color: AMBER }, { key: 'v:DMGYload', label: 'Y', color: BLUE }, { key: 'v:DMGZload', label: 'Z', color: TEAL }] },
      { type: 'trend', label: 'Axis position', unit: 'mm', series: [{ key: 'v:DMGXact', label: 'X', color: TEAL }, { key: 'v:DMGYact', label: 'Y', color: PURPLE }, { key: 'v:DMGZact', label: 'Z', color: AMBER }] },
      { type: 'trend', label: 'Feedrate', series: [{ key: 'v:DMGpath_feedrate1', label: 'Path feedrate', color: AMBER }] }],
    [{ type: 'kpi', key: 'v:DMGtoolnumber1', label: 'Tool' }, { type: 'kpi', key: 'v:DMGBact', label: 'B axis', unit: '°' }, { type: 'state', key: 'v:DMGcutting1', label: 'Cutting', map: { ON: ['Cutting', GREEN], OFF: ['Not cutting', GREY] } }])
);
