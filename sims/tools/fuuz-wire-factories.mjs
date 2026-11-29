/*
 * fuuz-wire-factories.mjs: the Fuuz devices and subscriptions for the four factory simulators, appended to
 * fuuz-wire.mjs's DEVICES (same shape: id, name, driver, uiPort, configuration, subscriptions(tags, settings)).
 * Subscription keys are the ones in each app's README "Fuuz subscriptions" table and in
 * fuuz/dashboards/factories.mjs; ids are sims.<device>.<key>.
 */
export const factoryDevices = sub => [
  {
    id: 'simsAutoPlantMqtt', name: 'sims: ACME Motors auto assembly plant (MQTT UNS + Sparkplug)', driver: 'mqttClient', uiPort: 7094,
    configuration: { brokerUrl: 'mqtt://auto-broker:1883' },
    async subscriptions() {
      return [
        { t: { id: 'uns' }, row: sub(this.id, 'uns', 'acme/spartanburg/#', 'mqttTopics', { topics: ['acme/spartanburg/#'], storeAndForward: false, continuousValues: false, payloadEncoding: 'json' }, 'UNS JSON: every metric of every shop (press, body, paint, GA, EOL, plant), retained, every 5 s') },
        { t: { id: 'sparkplug' }, row: sub(this.id, 'sparkplug', 'spBv1.0/ACME-Spartanburg/#', 'mqttTopics', { topics: ['spBv1.0/ACME-Spartanburg/#'], storeAndForward: false, continuousValues: false }, 'Sparkplug B, raw: one edge node per shop (protobuf passed as base64)') }
      ];
    }
  }
];
