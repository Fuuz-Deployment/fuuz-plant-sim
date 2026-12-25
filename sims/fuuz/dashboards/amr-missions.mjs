/*
 * amr-missions.mjs: the AMR missions kept in Fuuz: the records (two data models, their number sequence and who may use
 * them) and the site lists the flows check a new mission against. The flows are in amr-flow.mjs.
 *
 *   SimsAmrMission        one mission: what to move, its status, and when it reached each step of its life
 *     WAITING -> SENT -> RECEIVED -> ACKNOWLEDGED -> STARTED -> IN_PROCESS -> COMPLETED
 *     ends early as FAILED, CANCELLED or REJECTED (the fleet manager can never run it)
 *   SimsAmrMissionEvent   one line of its history. The ids are made from the mission, so a step that arrives twice is one
 *     event, and only one robot can be given a mission: the second "sent" event with the same id is refused.
 */
import { SITE, ROBOTS, TYPES, MISSIONS } from '../../apps/mqtt-amr-fleet/src/site.ts';
import { REQUEST_TYPES, PICKDROP, LOADS } from '../../apps/mqtt-amr-fleet/src/fleet.ts';

const MODULE = 'simsAmr', GROUP = 'plantSimulators';
export const OPEN = ['SENT', 'RECEIVED', 'ACKNOWLEDGED', 'STARTED', 'IN_PROCESS'], CLOSED = ['COMPLETED', 'FAILED', 'CANCELLED', 'REJECTED'];
/* a phase of the fleet manager -> the mission's status and the time it sets */
export const LIFE = {
  QUEUED: ['RECEIVED', 'receivedAt'], ASSIGNED: ['ACKNOWLEDGED', 'acknowledgedAt'],
  TO_SOURCE: ['STARTED', 'startedAt'], TO_CHARGER: ['STARTED', 'startedAt'], TO_PARKING: ['STARTED', 'startedAt'],
  LOADING: ['IN_PROCESS', 'inProcessAt'], TO_DESTINATION: ['IN_PROCESS', 'inProcessAt'], UNLOADING: ['IN_PROCESS', 'inProcessAt'],
  DONE: ['COMPLETED', 'completedAt'], FAILED: ['FAILED', 'completedAt'], CANCELLED: ['CANCELLED', 'completedAt']
};

/* what a mission can be on this site, as the request form lists it */
const defs = { ...Object.fromEntries(Object.entries(REQUEST_TYPES).map(([id, t]) => [id, { ...t, manual: true }])), ...MISSIONS };
export const LISTS = {
  types: Object.entries(defs).map(([id, t]) => ({ id, name: t.name, robotTypes: t.types, priority: t.priority, slaS: t.slaS, template: !t.manual })),
  stations: SITE.stations.map(s => ({ id: s.id, name: s.name, kind: s.kind, pickDrop: PICKDROP.includes(s.kind) })),
  robots: ROBOTS.map(r => ({ serial: r.serial, type: r.type, model: TYPES[r.type].seriesName })),
  priorities: [{ value: 1, label: '1 · urgent' }, { value: 2, label: '2 · normal' }, { value: 3, label: '3 · low' }],
  loads: LOADS
};
/* robot type -> the mission types it can do */
export const CAN = Object.fromEntries(Object.keys(TYPES).map(k => [k, LISTS.types.filter(t => t.robotTypes.includes(k)).map(t => t.id)]));

/* ---------- data models ---------- */
const field = (name, type, description, { create = true, update = true, unique = false, ...mfgx } = {}) => ({ name, type, description,
  metadata: { mfgx: { mutations: { create: { include: create }, update: { include: update } }, queries: { include: true }, where: { include: true }, ...mfgx }, unique } });
/* every query of the flows has one, so they stay fast with millions of missions */
const index = (name, ...fields) => ({ name, unique: false, fields });
const model = (id, name, description, fields, { indices, triggers, labelField, retentionDays }) => ({
  header: { id, name, description, dataModelKindId: 'reference', _customFields: { _externalId: null } },
  definition: { name, kind: 'Reference', description, metadata: { mfgx: { module: { id: MODULE, group: { id: GROUP } }, exposed: true, mutable: true, mutations: { create: true, update: true, del: true },
    dataChangeCapture: { exposed: !!retentionDays, retentionDays: retentionDays || 120 }, labelField, customFields: { exposed: true }, indices, ...(triggers ? { triggers } : {}) }, mongo: { collection: id + 's' } }, fields }
});

/* A step can overtake the one before it, and one is sent again until it is acknowledged: the status never goes back, and the
   first time of each step stays.
   Two flows can change a mission at once, so what comes too late changes nothing: a robot assigned after another attempt
   or after the mission ended, and a cancel of a waiting mission (it has no lastSeq) that a robot got in the meantime. */
const FIRST = ['receivedAt', 'acknowledgedAt', 'startedAt', 'inProcessAt', 'completedAt'];
export const KEEP_ORDER = `(
  $attempt := $type($before.attempt) = "number" ? $before.attempt : 0;
  $ended := $before.status in ${JSON.stringify(CLOSED)};
  $refused := $.status = "SENT" ? $ended or $.attempt <= $attempt
    : $.status = "WAITING" ? $ended
    : $.status = "CANCELLED" and $not($exists($.lastSeq)) and $before.status != "WAITING";
  $late := $exists($.lastSeq) and $exists($before.lastSeq) and $before.lastSeq != null and $.lastSeq < $before.lastSeq and $.status != "SENT";
  $refused ? $merge([$keys($).( $k := $; { $k: $lookup($before, $k) } )]) : $merge([$, $exists($.attempt) and $.attempt < $attempt ? { "attempt": $attempt } : {}, $late ? { "status": $before.status, "phase": $before.phase, "lastSeq": $before.lastSeq } : {},
    ${FIRST.map(f => `$before.${f} ? { "${f}": $before.${f} } : {}`).join(',\n    ')}])
)`;

export const MODELS = [
  model('simsAmrMission', 'SimsAmrMission', 'A mission for the simulated AMR fleet: created by a user or as a sample, given to a robot that asks, and followed until it is done. A trigger on update keeps the status from going back, keeps the first time of each step, and refuses a change that comes too late.', [
    field('id', 'ID!', 'Unique identifier.', { update: false, unique: true }),
    field('number', 'String!', 'Mission number from the sequence simsAmrMissionNumber, for example F-00012. The robots and the fleet manager use it as the mission id.', { create: false, update: false, sequence: { id: 'simsAmrMissionNumber' } }),
    field('status', 'String!', 'WAITING, SENT, RECEIVED, ACKNOWLEDGED, STARTED, IN_PROCESS, COMPLETED, FAILED, CANCELLED or REJECTED.'),
    field('missionType', 'String!', 'What to do: transport, charge, park, or a warehouse template (putaway, outbound, replenish, milkrun, empties).'),
    field('priority', 'Int!', '1 urgent, 2 normal, 3 low.'),
    field('requestedRobot', 'String!', 'The robot it is meant for, or ANY.'),
    field('requestedAt', 'DateTime!', 'When it was created.'),
    field('queueAt', 'DateTime', 'Its place in the queue: requestedAt plus half an hour per priority level. A robot that asks gets the earliest one it can do.'),
    field('dueAt', 'DateTime', 'When it should be done.'),
    field('source', 'String', 'Who created it: Fuuz dashboard or Sample.'),
    field('fromStation', 'String', 'Station to pick up at (transport).'),
    field('toStation', 'String', 'Station to bring it to, or the charger or parking spot. Empty: the fleet manager picks one.'),
    field('load', 'String', 'What it carries.'),
    field('route', 'String', 'The stations it visits, as the fleet manager reports them.'),
    field('robot', 'String', 'The robot that got it.'),
    field('attempt', 'Int', 'How often it was sent to a robot.'),
    field('needId', 'String', 'The request of the robot it was sent for.'),
    field('runId', 'String', 'The run of the simulator it was sent to.'),
    field('phase', 'String', 'The last step the fleet manager reported.'),
    field('lastSeq', 'Int', 'The number of that step.'),
    field('result', 'String', 'Why it failed or was sent back.'),
    field('neededAt', 'DateTime', 'When the robot asked for it.'),
    field('sentAt', 'DateTime', 'When Fuuz assigned it and sent it to the robot.'),
    field('receivedAt', 'DateTime', 'When the fleet manager had it.'),
    field('acknowledgedAt', 'DateTime', 'When the robot accepted it.'),
    field('startedAt', 'DateTime', 'When the robot started to drive.'),
    field('inProcessAt', 'DateTime', 'When it started to load. Empty for charge and park.'),
    field('completedAt', 'DateTime', 'When it ended.')
  ], { labelField: 'number', retentionDays: 30, triggers: { update: KEEP_ORDER }, indices: [
    index('next_mission', 'status', 'missionType', 'requestedRobot', 'queueAt'),   /* a robot asks */
    index('robot_status', 'robot', 'status'),                                      /* its missions of an earlier run */
    index('status_queue', 'status', 'queueAt'),                                    /* Missions tab: what is waiting */
    index('status_requested', 'status', 'requestedAt', 'sentAt')                   /* Missions tab: the newest */
  ] }),
  model('simsAmrMissionEvent', 'SimsAmrMissionEvent', 'One line of the history of a SimsAmrMission. Never changed after it is written.', [
    field('id', 'ID!', 'Made from the mission and the step, so the same step is one event.', { update: false, unique: true }),
    field('phase', 'String!', 'SENT, or the step the fleet manager reported.'),
    field('occurredAt', 'DateTime!', 'When it happened.'),
    field('recordedAt', 'DateTime', 'When Fuuz recorded it.'),
    field('robot', 'String', 'The robot.'),
    field('simsAmrMissionId', 'ID!', 'Unique identifier of the SimsAmrMission.'),
    field('simsAmrMission', 'SimsAmrMission!', 'The mission.', { relation: { fields: { from: 'simsAmrMissionId', to: 'id' }, deletionReferenceBehavior: 'cascade' } })
  ], { labelField: 'phase', indices: [index('mission_time', 'simsAmrMissionId', 'occurredAt'), index('occurred', 'occurredAt')] })
];

export const SEQUENCE = { id: 'simsAmrMissionNumber', name: 'Plant Sim AMR Mission Number', type: 'String', increment: 1, prefix: 'F-', suffix: '', zeroPadding: 5, _customFields: { _externalId: null } };

/* What the Plant Simulators role needs besides the shared policy (access.mjs): the mission records and their history page. */
const CF = { _customFields: { _externalId: null } };
const policy = (id, name, description, statements) => ({ id, name, description, policy: { statements: statements.map(([actions, resource]) => ({ effect: 'allow', actions, resources: [resource], rules: [] })) }, ...CF });
export const MISSION_ACCESS = {
  AccessControlPolicy: [
    policy('plantSimAmrMissions', 'Plant Simulators: AMR missions', 'Follow the missions of the simulated AMR fleet.', [
      [['graphql:query'], `graphql:${GROUP}:${MODULE}:*`], [['orchestration:executeFlow'], 'orchestration:dataFlow:simsAmrMissionHistory']]),
    policy('plantSimAmrMissionsOperate', 'Plant Simulators: AMR missions, operate', 'Create and cancel missions of the simulated AMR fleet.', [
      [['graphql:create', 'graphql:update', 'graphql:upsert', 'graphql:mutate'], `graphql:${GROUP}:${MODULE}:*`]])
  ],
  AccessControlPolicyGroupAccessControlPolicy: [['plantSimulatorsViewers', 'plantSimAmrMissions'], ['plantSimulatorsOperators', 'plantSimAmrMissionsOperate']]
    .map(([g, p]) => ({ id: `${g}.${p}`, accessControlPolicyGroupId: g, accessControlPolicyId: p, ...CF }))
};
