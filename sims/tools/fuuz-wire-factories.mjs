/*
 * fuuz-wire-factories.mjs: the Fuuz devices and subscriptions for the four factory simulators, appended to
 * fuuz-wire.mjs's DEVICES (same shape: id, name, driver, uiPort, configuration, subscriptions(tags, settings)).
 * Subscription keys are the ones in each app's README "Fuuz subscriptions" table and in
 * fuuz/dashboards/factories.mjs; ids are sims.<device>.<key>.
 */
export const factoryDevices = sub => [
  {
    id: 'simsDistilleryModbus', name: 'sims: ACME Distilling bourbon distillery (Productivity PLC, Modbus TCP)', driver: 'modbusTCP', uiPort: 7093,
    configuration: { host: 'host.docker.internal', port: 5593, scanRateSeconds: 1 },
    async subscriptions() {
      /* register blocks from apps/modbus-distillery/README.md "Fuuz subscriptions" (0-based; 32-bit values low word first) */
      const blocks = [
        ['COOK', 'Input Register', 0, 20, 'Mash cooker + mill: state, mash temp, batch number'],
        ['FERM', 'Input Register', 100, 12, 'Fermentation summary (the most active fermenter): FV, state, temp, ABV, SG, hours'],
        ['STILL', 'Input Register', 200, 16, 'Beer still + doubler / spirit safe: cut, low wines proof, safe ABV'],
        ['SPIRIT', 'Input Register', 300, 14, 'Spirit receiver: proof gallons today, volume, ABV'],
        ['WHSE', 'Input Register', 400, 16, 'Barrel filling + rickhouse: barrels filled today, in bond, temperature, angels share'],
        ['BOTTLE', 'Input Register', 500, 18, 'Bottling line: state, bpm, OEE, A/P/Q, good bottles, cases'],
        ['PLANT', 'Input Register', 600, 10, 'Active alarm code, plant state, heartbeat, utilities'],
        ['STATUS', 'Discrete Input', 0, 16, 'Status bits: plant running, cooker, mill, beer still, hearts, filling, bottling, alarm']
      ];
      return blocks.map(([key, registerType, address, length, d]) => ({ t: { id: key }, row: sub(this.id, key, `${registerType} ${address}+${length}`, 'modbusValues', { address, length, registerType, swapEndianness: false, storeAndForward: false, continuousValues: true }, d) }));
    }
  },
  {
    id: 'simsAerospaceOpcua', name: 'sims: ACME Aerostructures plant (OPC UA)', driver: 'opcuaClient', uiPort: 7091, opcuaPort: 4891, opcuaPath: '/UA/Aerospace',
    configuration: { endpoint: 'opc.tcp://host.docker.internal:4891/UA/Aerospace', applicationName: 'FuuzDeviceGateway', securityMode: 'None', securityPolicy: 'None' },
    async subscriptions() {
      /* [key, path under ENT-ACME/SITE-WICHITA] from apps/opcua-aerospace/README.md "Fuuz subscriptions" (one OPC UA session each) */
      const face = [
        ['cr_temp', 'AREA-COMPOSITES/LINE-CLEANROOM/CR01/Temp'], ['afp_ply_count', 'AREA-COMPOSITES/LINE-LAYUP/LAY01/PlyCount'],
        ['ac1_phase', 'AREA-COMPOSITES/LINE-CURE/AC01/Phase'], ['ac1_phase_text', 'AREA-COMPOSITES/LINE-CURE/AC01/PhaseText'],
        ['ac1_lag_tc', 'AREA-COMPOSITES/LINE-CURE/AC01/LagTC'], ['ac1_load_id', 'AREA-COMPOSITES/LINE-CURE/AC01/LoadId'],
        ['cnc1_program_state', 'AREA-MACHINING/LINE-5AXIS/CNC01/Production/ActiveProgram/State'], ['cnc1_spindle_load', 'AREA-MACHINING/LINE-5AXIS/CNC01/Monitoring/Spindle1/Load'],
        ['cnc1_parts_produced', 'AREA-MACHINING/LINE-5AXIS/CNC01/Production/PartsProduced'], ['ut1_indications', 'AREA-QUALITY/LINE-NDT/UT01/Indications'],
        ['cmm_kc_cpk', 'AREA-QUALITY/LINE-CMM/CMM01/KC07/Cpk'], ['jig1_fasteners', 'AREA-ASSEMBLY/LINE-JIGS/JIG01/FastenersInstalled'],
        ['work_order', 'AREA-OPS/LINE-TRACE/MES01/WorkOrder'], ['serial_started', 'AREA-OPS/LINE-TRACE/MES01/LastSerialStarted'],
        ['ncr_open', 'AREA-OPS/LINE-TRACE/MES01/NCROpen'], ['fpy', 'AREA-OPS/LINE-TRACE/MES01/FirstPassYield'],
        ['alarm_code', 'AREA-OPS/LINE-SCADA/ALM01/ActiveAlarmCode'], ['alarm_text', 'AREA-OPS/LINE-SCADA/ALM01/ActiveAlarmText']
      ];
      return face.map(([key, p]) => ({ t: { id: key }, row: sub(this.id, key, p, 'nodeValues', { nodes: ['ns=1;s=ENT-ACME/SITE-WICHITA/' + p], storeAndForward: false, continuousValues: true }, 'aerospace ' + p.split('/').slice(-2).join('/')) }));
    }
  },
  {
    id: 'simsCheeseLogix', name: 'sims: ACME Creamery cheese plant (ControlLogix 1756-L85E)', driver: 'ethernetIpPlc', uiPort: 7092,
    configuration: { ip: 'host.docker.internal', slot: 0, scanRateSeconds: 1 },   /* the simulator on this computer (its EtherNet/IP host port is 44892: see fuuz-wire.mjs's simsLogixL83e) */
    async subscriptions() {
      /* [key, tag, type, scope] from apps/enip-cheese/README.md "Fuuz subscriptions" */
      const face = [
        ['rcv_raw_milk', 'RawMilk_L', 'REAL', 'Reception'], ['bay1_milk_temp', 'Bay1.MilkTemp', 'REAL'], ['htst_hold_temp', 'HTST.HoldTemp', 'REAL'],
        ['htst_state', 'HTST.StateText', 'STRING'], ['htst_forward', 'HTST.FDVForward', 'BOOL'], ['vat1_phase', 'Vat1.Phase', 'DINT'],
        ['vat1_phase_text', 'Vat1.PhaseText', 'STRING'], ['vat1_batch', 'Vat1.BatchID', 'STRING'], ['vat1_temp', 'Vat1.Temp', 'REAL'], ['vat1_ph', 'Vat1.pH', 'REAL'],
        ['mill_ph', 'Cheddar.MillpH', 'REAL'], ['blocks_formed', 'Cheddar.BlocksFormed', 'DINT'], ['brine_salt', 'Brine.SaltPct', 'REAL'], ['room1_temp', 'Room1.Temp', 'REAL'],
        ['pkg_oee', 'Pkg.OEE', 'REAL'], ['plant_yield', 'Plant.YieldPct', 'REAL'], ['alarm_code', 'Plant.AlarmCode', 'DINT'], ['alarm_text', 'Plant.AlarmText', 'STRING']
      ];
      return face.map(([key, tag, type, scope]) => ({ t: { id: key }, row: sub(this.id, key, scope ? `Program:${scope}.${tag}` : tag, 'tagValues',
        { tag, type, ...(scope ? { scope } : {}), storeAndForward: false, continuousValues: true }, `cheese plant ${scope ? 'Program:' + scope + '.' : ''}${tag} (${type})`) }));
    }
  },
  {
    id: 'simsAutoPlantMqtt', name: 'sims: ACME Motors auto assembly plant (MQTT UNS + Sparkplug)', driver: 'mqttClient', uiPort: 7094,
    configuration: { brokerUrl: 'mqtt://mqtt-broker:1883' },   /* the shared broker, as for simsMqttFactory */
    async subscriptions() {
      return [
        { t: { id: 'uns' }, row: sub(this.id, 'uns', 'acme/spartanburg/#', 'mqttTopics', { topics: ['acme/spartanburg/#'], storeAndForward: false, continuousValues: false, payloadEncoding: 'json' }, 'UNS JSON: every metric of every shop (press, body, paint, GA, EOL, plant), retained, every 5 s') },
        { t: { id: 'sparkplug' }, row: sub(this.id, 'sparkplug', 'spBv1.0/ACME-Spartanburg/#', 'mqttTopics', { topics: ['spBv1.0/ACME-Spartanburg/#'], storeAndForward: false, continuousValues: false }, 'Sparkplug B, raw: one edge node per shop (protobuf passed as base64)') }
      ];
    }
  }
];
