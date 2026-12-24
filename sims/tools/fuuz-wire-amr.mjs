/*
 * fuuz-wire-amr.mjs: the Fuuz device and subscriptions for the AMR fleet (apps/mqtt-amr-fleet), appended to
 * fuuz-wire.mjs's DEVICES (same shape as fuuz-wire-factories.mjs). Subscription ids are sims.<device>.<key>; the keys
 * are the ones fuuz/dashboards/amr.mjs reads.
 *
 * VDA 5050 is MQTT + JSON, so the gateway's mqttClient driver reads it as is. The mqtt-factory AGVs share the broker
 * and the uagv/v2/ prefix (manufacturer ACME-AGV), so the topics name this fleet's two manufacturers.
 */
const VDA = kind => ['ACME-Robotics', 'VectorMotion'].map(m => `uagv/v2/${m}/+/${kind}`);
const json = topics => ({ topics, storeAndForward: false, continuousValues: false, payloadEncoding: 'json' });

export const amrDevices = sub => [
  {
    /* the fleet manager's REST API, for the dashboard's mission requests (flow simsAmrMissionRequest); no subscriptions */
    id: 'simsAmrFleetRest', name: 'sims: ACME Columbus DC fleet manager REST API (HTTP Client)', driver: 'HTTPClient', uiPort: 7053,
    configuration: { baseUrl: 'http://host.docker.internal:8053', headers: { Accept: 'application/json', 'Content-Type': 'application/json' } },
    async subscriptions() { return []; }
  },
  {
    id: 'simsAmrFleetMqtt', name: 'sims: ACME Columbus DC AMR fleet (VDA 5050 2.0 + fleet manager, MQTT)', driver: 'mqttClient', uiPort: 7053,
    configuration: { brokerUrl: 'mqtt://mqtt-broker:1883' },
    async subscriptions() {
      return [
        ['state', 'uagv/v2/+/+/state', VDA('state'), 'VDA 5050 state of every robot: order, position, battery, loads, actions, errors (on every event and every 5 s)'],
        ['visualization', 'uagv/v2/+/+/visualization', VDA('visualization'), 'VDA 5050 visualization: position and velocity of every robot, 1 Hz'],
        ['connection', 'uagv/v2/+/+/connection', VDA('connection'), 'VDA 5050 connection: ONLINE / OFFLINE / CONNECTIONBROKEN (Last Will), retained'],
        ['factsheet', 'uagv/v2/+/+/factsheet', VDA('factsheet'), 'VDA 5050 factsheet of every robot (type, limits, supported actions), retained'],
        ['fleet', 'acme/columbus-dc/fleet/#', ['acme/columbus-dc/fleet/#'], 'Fleet manager: kpi and missions (retained, every 5 s), events, status'],
        ['steps', 'acme/columbus-dc/fleet/missions/steps', ['acme/columbus-dc/fleet/missions/steps'], 'Fleet manager: each step of a requested mission, for the flow simsAmrMissionAck to acknowledge']
      ].map(([key, name, topics, d]) => ({ t: { id: key }, row: sub(this.id, key, name, 'mqttTopics', json(topics), d) }));
    }
  }
];
