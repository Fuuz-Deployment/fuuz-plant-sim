#!/usr/bin/env node
/*
 * build.mjs: the Fuuz records of the edge data reduction package, from config.json.
 *
 *   node build.mjs            writes dist/fuuz-edge-aggregation.json
 *
 *   on-prem    InfluxDB 3 table tag_raw (database historian_raw): 96 tags at 10 Hz (~960 rows/s), written by the historian
 *              simulator's high-rate feeder (sims/apps/historian, src/hf-feeder.ts), kept 4 h
 *
 *   devices    simsEdgeHistorian     HTTP Client, InfluxDB 3 HTTP API (GET /api/v3/query_sql), no logon (sim only)
 *              simsEdgeIngestServer  HTTP Server on the gateway (port 5744): POST /edge/aggregates -> subscription data
 *              simsEdgeIngestClient  HTTP Client posting into it (http://127.0.0.1:5744)
 *   flows      simsEdgeAggregate        Edge, bound to the gateway. cron every 5 minutes -> one date_bin query for the
 *                                       last closed window (per tag: avg, min, max, first, last, stddev, samples, good
 *                                       samples) -> shape the batch -> POST it to the ingest subscription. A failed run
 *                                       posts { error } instead, so the cloud sees it.
 *              simsEdgeAggregateStore   Integration (cloud). Listens to the ingest subscription and upserts the rows into
 *                                       SimsEdgeAggregate (id <site>.<tag>.<windowStart>) and the window's summary into
 *                                       SimsEdgeAggregateBatch (raw rows, aggregate rows, reduction).
 *              simsEdgeAggregateVolume  System. Raw versus aggregated volume over the last N windows, plus what the
 *                                       on-prem table holds now: { windows?: 288 }
 *              simsIngestHealth         (shared) answers GET / on the ingest server
 *   models     SimsEdgeAggregate, SimsEdgeAggregateBatch
 *
 * Why the hand-off through an HTTP Server subscription: the gateway's flow user cannot write to tenant data models or
 * start a tenant flow (see sims/apps/mtconnect-cnc/fuuz/build.mjs), but a device function call needs neither, and a
 * subscription's data reaches any cloud flow. The same pattern as the MTConnect, i3X and AI pod packages.
 *
 * The edge flow passes nothing through flow context: the window travels inside the SQL as two constant columns
 * (wfrom, wto) of a one-row table LEFT JOINed to the aggregates, so InfluxDB answers it on every row, and on a row of
 * its own when the window has no raw data. The shape step reads it from there. Run the flow by hand with { "windowEnd": "<ISO>" } to aggregate a
 * given window again (the rows are upserted, so a re-run replaces them).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../../../fuuz/gateway.mjs';
import { ingestHealthFlow, ingestHealthEndpoints } from '../../../tools/fuuz-ingest-health.mjs';
import { reason } from '../../../tools/fuuz-reason.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const cfg = readConfig(path.join(HERE, 'config.json'));
const GW = cfg.gateway;
const H = cfg.historian, I = cfg.ingest, A = cfg.aggregate, M = cfg.models;
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
const Q = JSON.stringify;

export const FLOW_EDGE = 'simsEdgeAggregate';
export const FLOW_STORE = 'simsEdgeAggregateStore';
export const FLOW_VOLUME = 'simsEdgeAggregateVolume';
export const FLOW_BACKFILL = 'simsEdgeAggregateBackfill';
export const INGEST_PATH = `${I.pathPrefix}${I.key}`;
export const WINDOW_MS = A.windowMinutes * 60000;
const lowerFirst = s => s[0].toLowerCase() + s.slice(1);
const DESC = 'Edge data reduction package (sims/fuuz/historian/edge).';

/* ------------------------------------------------------------------------------------------------ edge flow transforms */

/* the SQL of one window's aggregates (InfluxDB 3 / DataFusion), from and to as ISO strings in JSONata variables */
const aggSql = (from, to) => `"SELECT w.wfrom, w.wto, a.ts, a.site, a.asset, a.tag, a.unit, a.samples, a.mean, a.vmin, a.vmax, a.opening, a.closing, a.sd, a.good " &
    "FROM (SELECT '" & ${from} & "' AS wfrom, '" & ${to} & "' AS wto) w LEFT JOIN (" &
    "SELECT date_bin(INTERVAL '${A.bucketSeconds} seconds', time) AS ts, site, asset, tag, last_value(unit ORDER BY time) AS unit, count(*) AS samples, avg(value) AS mean, " &
    "min(value) AS vmin, max(value) AS vmax, first_value(value ORDER BY time) AS opening, last_value(value ORDER BY time) AS closing, stddev_samp(value) AS sd, " &
    "sum(CASE WHEN quality = 'GOOD' THEN 1 ELSE 0 END) AS good " &
    "FROM ${H.table} WHERE time >= '" & ${from} & "' AND time < '" & ${to} & "' GROUP BY 1, site, asset, tag) a ON true ORDER BY a.tag, a.ts"`;
export const sqlPath = sqlExpr => `"/api/v3/query_sql?db=${encodeURIComponent(H.database)}&format=json&q=" & $encodeUrlComponent(${sqlExpr})`;

/* 1. the window and its query. Input: the cron payload ({}), or { windowEnd } to aggregate a given window. */
export const QUERY_TRANSFORM = String.raw`(
  $w := ${WINDOW_MS};
  $endMs := $exists($.windowEnd) ? $floor($toMillis($string($.windowEnd)) / $w) * $w : $floor(($millis() - ${A.settleSeconds * 1000}) / $w) * $w;
  $from := $fromMillis($endMs - $w); $to := $fromMillis($endMs);
  { "path": ${sqlPath(aggSql('$from', '$to'))} }
)`;

/* 2. InfluxDB's answer (a JSON array of rows; a null column is left out of a row) -> the batch sent to the cloud */
export const SHAPE_TRANSFORM = String.raw`(
  $res := response;
  $b := $type($res.body) = "string" ? ($substring($trim($res.body), 0, 1) in ["[", "{"] ? $eval($res.body) : undefined) : $res.body;
  $res.statusCode != 200 or $type($b) != "array" or $count($b) = 0 ?
    $error("historian query failed (HTTP " & $string($res.statusCode) & "): " & ($exists($b.error) ? $string($b.error) : $substring($string($res.body), 0, 300))) : (
  $z := function($t) { $contains($t, /(Z|[+-][0-9][0-9]:[0-9][0-9])$/) ? $t : $t & "Z" };
  $win := $b[0];
  $rows := [$b[$exists(tag)]];
  $r4 := function($v) { $type($v) = "number" ? $round($v, 4) : undefined };
  $aggs := [$map($rows, function($r) { (
    $start := $toMillis($z($r.ts));
    $n := $number($r.samples); $good := $exists($r.good) ? $number($r.good) : 0;
    $pct := $n > 0 ? $good / $n : 0;
    {
      "id": $r.site & "." & $replace($r.tag, "/", ".") & "." & $fromMillis($start),
      "site": $r.site, "asset": $r.asset, "tag": $r.tag, "unit": $r.unit,
      "windowStart": $fromMillis($start), "windowEnd": $fromMillis($start + ${A.bucketSeconds * 1000}), "bucketSeconds": ${A.bucketSeconds},
      "avg": $r4($r.mean), "min": $r4($r.vmin), "max": $r4($r.vmax), "first": $r4($r.opening), "last": $r4($r.closing), "stddev": $r4($r.sd),
      "samples": $n, "goodSamples": $good, "goodPct": $round($pct * 100, 2),
      "quality": $pct = 1 ? "GOOD" : $pct >= 0.8 ? "UNCERTAIN" : "BAD"
    }
  ) })];
  $raw := $count($aggs) > 0 ? $sum($aggs.samples) : 0;
  {
    "gateway": ${Q(GW)}, "table": ${Q(H.table)},
    "windowStart": $fromMillis($toMillis($z($win.wfrom))), "windowEnd": $fromMillis($toMillis($z($win.wto))), "bucketSeconds": ${A.bucketSeconds},
    "tags": $count($distinct($aggs.tag)), "rawRows": $raw, "aggregateRows": $count($aggs),
    "reduction": $count($aggs) > 0 ? $round($raw / $count($aggs), 1) : 0,
    "rawRatePerSecond": $round($raw / ${WINDOW_MS / 1000}, 1),
    "aggregatedAt": $now(),
    "aggregates": $aggs
  }
))`;

/* the catch path: what failed goes to the cloud as a batch without rows */
export const EDGE_FAIL_TRANSFORM = `{ "gateway": ${Q(GW)}, "table": ${Q(H.table)}, "error": ${reason('the historian did not answer')}, "aggregatedAt": $now(), "aggregates": [] }`;

/* ------------------------------------------------------------------------------------------------ cloud flow transforms */

/* the subscription message -> the batch the edge flow posted */
/* the subscription message as a list of batches. One message is one batch when the link is up; after a cut, store and
   forward (continuousValues) hands on every held batch in one message, as an array */
export const PARSE_TRANSFORM = `(
  $one := function($x) { ( $v := $type($x) = "string" ? $eval($x) : $x; $v := $exists($v.body) ? $v.body : $v; $type($v) = "string" ? $eval($v) : $v ) };
  $vals := $type(value) = "array" ? value : [value];
  [$vals.( $b := $one($); $type($b) = "array" ? $b : [$b] )]
)`;

export const AGG_UPSERT = `mutation SimsEdgeAggregateUpsert($p: [${M.aggregate}UpsertPayloadInput!]!) { upsert${M.aggregate}(payload: $p) { id } }`;
export const BATCH_UPSERT = `mutation SimsEdgeAggregateBatchUpsert($p: [${M.batch}UpsertPayloadInput!]!) { upsert${M.batch}(payload: $p) { id } }`;

export const AGG_VARIABLES = `(
  $t := $now();
  { "p": [$state.context.batches.( $b := $; $map($b.aggregates, function($a) { (
    $row := $merge([$a, { "gatewayId": $b.gateway, "receivedAt": $t }]);
    { "where": { "id": $a.id }, "create": $row, "update": $sift($row, function($v, $k) { $k != "id" }) }
  ) }) )] }
)`;

export const BATCH_VARIABLES = `(
  $t := $now();
  { "p": [$state.context.batches.( $b := $; $row := $sift({
    "id": $exists($b.windowStart) ? $b.gateway & "." & $b.windowStart : $b.gateway & ".error." & $b.aggregatedAt,
    "gatewayId": $b.gateway, "windowStart": $b.windowStart, "windowEnd": $b.windowEnd, "bucketSeconds": $b.bucketSeconds,
    "tags": $b.tags, "rawRows": $b.rawRows, "aggregateRows": $count($b.aggregates), "reduction": $b.reduction,
    "rawRatePerSecond": $b.rawRatePerSecond, "error": $b.error, "aggregatedAt": $b.aggregatedAt, "receivedAt": $t
  }, function($v) { $exists($v) and $v != null });
    { "where": { "id": $row.id }, "create": $row, "update": $sift($row, function($v, $k) { $k != "id" }) } )] }
)`;

export const LOG_TRANSFORM = `$join($state.context.batches.( $b := $; $exists($b.error) ? "edge aggregation failed on " & $b.gateway & ": " & $b.error :
  $b.windowStart & " .. " & $b.windowEnd & ": " & $string($b.rawRows) & " raw rows on-prem -> " & $string($count($b.aggregates)) & " aggregate rows stored (" & $string($b.reduction) & ":1)" ), "; ")`;

/* ---------------------------------------------------------------------------------------------- backfill (System) */
/* Redo windows from the cloud, e.g. ones lost before the gateway was back: each window is aggregated in the historian the
   way the edge flow does it (QUERY_TRANSFORM, SHAPE_TRANSFORM), through the gateway, and stored with the store flow's
   upserts. Input { windowEnds: [ISO] } (or one ISO string). Only while the raw rows are still on-prem (TTL): a window
   with no raw rows is reported, not stored, so it never overwrites aggregates stored earlier with an empty batch. */
export const BACKFILL_TRANSFORM = String.raw`(
  $ends := $type(windowEnds) = "array" ? windowEnds : $exists(windowEnds) ? [windowEnds] : $error("give windowEnds: [ISO], the end of each 5-minute window");
  $all := [$ends.(
    $q := { "windowEnd": $ }.(${QUERY_TRANSFORM});
    $x := $executeDeviceFunction({ "deviceId": ${Q(H.id)}, "functionId": "HTTPRequest", "functionTimeoutSeconds": ${+cfg.timeoutSeconds || 30},
      "request": { "type": "GET", "path": $q.path, "headers": {}, "responseType": "text" } });
    $exists($x.error) and $x.error != null ? $error("historian call failed for the window ending " & $ & ": " & ($type($x.error) = "string" ? $x.error : $string($x.error.message))) :
      { "response": $x.response }.(${SHAPE_TRANSFORM})
  )];
  { "batches": [$all[rawRows > 0 and $count(aggregates) > 0]], "skipped": [$all[$not(rawRows > 0 and $count(aggregates) > 0)].windowStart] }
)`;
export const BACKFILL_RESPONSE = `{ "data": {
  "stored": [$state.context.batches.{ "windowStart": windowStart, "rawRows": rawRows, "aggregateRows": $count(aggregates) }],
  "skipped": $state.context.skipped,
  "note": $count($state.context.skipped) > 0 ? "skipped: no raw rows on-prem for these windows (older than the historian's TTL, or not written yet); nothing was changed for them" : null
} }`;

/* ------------------------------------------------------------------------------------------------ volume (System) */

export const VOLUME_QUERY = `query SimsEdgeAggregateVolume($n: Int!) { batches: ${lowerFirst(M.batch)}(where: {}, first: $n, orderBy: [{ field: aggregatedAt, direction: desc }]) { edges { node { id windowStart windowEnd tags rawRows aggregateRows reduction rawRatePerSecond error aggregatedAt receivedAt } } } }`;
export const VOLUME_VARIABLES = `{ "n": $exists($.windows) and $number($.windows) > 0 ? $floor($number($.windows)) : ${cfg.volumeWindows} }`;

/* the batches (query answer) plus one call to the on-prem table: what is held there now */
export const VOLUME_TRANSFORM = String.raw`(
  $all := [batches.edges.node];
  $ok := [$all[$not($exists(error)) or error = null]];
  $raw := $count($ok) > 0 ? $sum($ok.rawRows) : 0; $agg := $count($ok) > 0 ? $sum($ok.aggregateRows) : 0;
  $days := $count($ok) * ${WINDOW_MS} / 86400000;
  $x := $executeDeviceFunction({ "deviceId": ${Q(H.id)}, "functionId": "HTTPRequest", "functionTimeoutSeconds": ${+cfg.timeoutSeconds || 30},
    "request": { "type": "GET", "path": ${sqlPath(Q(`SELECT count(*) AS n, min(time) AS oldest, max(time) AS newest FROM ${H.table}`))}, "headers": {}, "responseType": "text" } });
  $body := $type($x.response.body) = "string" ? ($substring($trim($x.response.body), 0, 1) in ["[", "{"] ? $eval($x.response.body) : {}) : $x.response.body;
  $z := function($t) { $exists($t) ? ($contains($t, /(Z|[+-][0-9][0-9]:[0-9][0-9])$/) ? $t : $t & "Z") : null };
  /* the cloud's $executeDeviceFunction answers error: null on success, and $exists(null) is true */
  $onPrem := $exists($x.error) and $x.error != null ? { "error": $type($x.error) = "string" ? $x.error : $string($x.error.message) } :
    $x.response.statusCode = 200 and $type($body) = "array" ? { "table": ${Q(H.table)}, "rows": $exists($body[0].n) ? $number($body[0].n) : 0, "oldest": $z($body[0].oldest), "newest": $z($body[0].newest) } :
    { "error": "HTTP " & $string($x.response.statusCode) & ": " & ($exists($body.error) ? $string($body.error) : "no answer") };
  {
    "ok": true,
    "windows": $count($ok), "failedRuns": $count($all) - $count($ok),
    "from": $fromMillis($min($map($ok.windowStart, function($v) { $toMillis($v) }))), "to": $fromMillis($max($map($ok.windowEnd, function($v) { $toMillis($v) }))),
    "rawRows": $raw, "aggregateRows": $agg, "reduction": $agg > 0 ? $round($raw / $agg, 1) : null,
    "rawRowsPerDay": $days > 0 ? $round($raw / $days) : null, "aggregateRowsPerDay": $days > 0 ? $round($agg / $days) : null,
    "latest": $all[0],
    "onPrem": $onPrem
  }
)`;

/* ------------------------------------------------------------------------------------------------ records */

/* no Authorization header: the historian's InfluxDB runs without a logon (sim only). For an InfluxDB 3 with one, add
   Authorization: Bearer <token> to the device's headers in the tenant */
export function historianDevice() {
  return {
    id: H.id, name: H.name, deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60,
    description: `${DESC} InfluxDB 3 HTTP API (/api/v3/query_sql SQL, database ${H.database}) of the on-prem historian, read by the edge flow ${FLOW_EDGE}.`,
    configuration: { baseUrl: H.baseUrl, headers: { Accept: 'application/json' } }
  };
}

const fld = (name, type, extra = {}) => ({ name, type, metadata: extra });
const SPECS = [
  { name: M.aggregate, label: 'id', description: 'Edge aggregate: one row per tag per window, computed on the device gateway from the raw 10 Hz data in the on-prem historian (id <site>.<tag>.<windowStart>).',
    fields: [fld('id', 'ID!', { unique: true }), fld('site', 'String!'), fld('asset', 'String'), fld('tag', 'String!'), fld('unit', 'String'),
      fld('windowStart', 'DateTime!'), fld('windowEnd', 'DateTime!'), fld('bucketSeconds', 'Int'),
      fld('avg', 'Float'), fld('min', 'Float'), fld('max', 'Float'), fld('first', 'Float'), fld('last', 'Float'), fld('stddev', 'Float'),
      fld('samples', 'Int'), fld('goodSamples', 'Int'), fld('goodPct', 'Float'), fld('quality', 'String'), fld('gatewayId', 'String'), fld('receivedAt', 'DateTime')],
    indices: [['windowStart', false], ['tag', false]] },
  { name: M.batch, label: 'id', description: 'Edge aggregation run: one row per window (id <gateway>.<windowStart>): raw rows read on-prem, aggregate rows sent, the reduction, or the error of a failed run.',
    fields: [fld('id', 'ID!', { unique: true }), fld('gatewayId', 'String'), fld('windowStart', 'DateTime'), fld('windowEnd', 'DateTime'), fld('bucketSeconds', 'Int'),
      fld('tags', 'Int'), fld('rawRows', 'Int'), fld('aggregateRows', 'Int'), fld('reduction', 'Float'), fld('rawRatePerSecond', 'Float'),
      fld('error', 'String'), fld('aggregatedAt', 'DateTime'), fld('receivedAt', 'DateTime')],
    indices: [['aggregatedAt', false]] }
];

export const MODELS = SPECS.map(s => {
  const id = lowerFirst(s.name);
  return {
    dataModel: { id, name: s.name, description: s.description, dataModelKindId: 'reference', dataModelTypeId: 'transactional', moduleId: cfg.module },
    version: { number: '1', description: `${cfg.package.version}: ${s.description}`, dataModelTypeId: 'transactional', modelDefinition: {
      name: s.name, description: s.description, kind: 'Reference', fields: s.fields,
      metadata: { mfgx: { module: { id: cfg.module, group: { id: cfg.moduleGroup.id } }, exposed: true, labelField: s.label,
        mutations: { create: true, update: true, del: true, upsert: true },
        indices: s.indices.map(([f, unique]) => ({ name: `${id}${f[0].toUpperCase()}${f.slice(1)}`, fields: [f], unique })) },
        mongo: { collection: id }, graphql: { type: 'Object' } } } }
  };
});

export function build() {
  const devices = [
    historianDevice(),
    { id: I.server, name: 'sims: edge aggregates ingest (HTTP Server on the gateway)', deviceDriverId: 'HTTPServer', active: true, statusSyncIntervalSeconds: 60, description: DESC,
      configuration: { port: I.port, endpoints: ingestHealthEndpoints(), requestSizeLimit: '5mb' } },
    { id: I.client, name: 'sims: edge aggregates ingest client (posts into the HTTP Server)', deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60, description: DESC,
      configuration: { baseUrl: `http://127.0.0.1:${I.port}`, headers: { 'Content-Type': 'application/json' } } }
  ];
  const links = devices.map(d => ({ id: `${GW}.${d.id}`, deviceGatewayId: GW, deviceId: d.id }));
  const subscriptions = [{
    id: `sims.${I.server}.${I.key}`, name: INGEST_PATH, description: `Edge aggregates, one batch per window, posted by ${FLOW_EDGE}`,
    deviceGatewayDeviceId: `${GW}.${I.server}`, deviceSubscriptionTypeId: 'httpEndpoint', updateFrequencySeconds: 1, publishLocalOnly: false,
    /* continuousValues: every batch is a message. With false, the gateway's store and forward sends only the newest
       held value per subscription after a cut, and every earlier window is lost */
    configuration: { path: INGEST_PATH, storeAndForward: true, continuousValues: true }
  }];

  const n = (id, name, type, data) => ({ id, name, type, logging: LOG, data });
  const edge = [
    n('sched', `Every ${A.windowMinutes} minutes`, 'cronSchedule', { schedule: A.cron, payload: {}, nextNodes: ['try'] }),
    n('try', 'Try the window', 'tryCatch', { tryNextNodes: ['win'], catchNextNodes: ['fail'] }),
    n('win', 'Window and query', 'transform', { transform: QUERY_TRANSFORM, nextNodes: ['get'] }),
    n('get', 'Aggregate in the historian (date_bin)', 'executeDeviceFunction V2', {
      deviceIdTransform: Q(H.id), functionIdTransform: Q('HTTPRequest'), functionTimeoutSecondsTransform: String(cfg.timeoutSeconds || 30),
      requestTransform: { type: Q('GET'), path: 'path', responseType: Q('text') }, nextNodes: ['shape'] }),
    n('shape', 'Shape the batch', 'transform', { transform: SHAPE_TRANSFORM, nextNodes: ['post'] }),
    n('fail', 'Report the failure', 'transform', { transform: EDGE_FAIL_TRANSFORM, nextNodes: ['post'] }),
    n('post', 'POST to the cloud (ingest subscription)', 'executeDeviceFunction V2', {
      deviceIdTransform: Q(I.client), functionIdTransform: Q('HTTPRequest'), functionTimeoutSecondsTransform: '15',
      requestTransform: { type: Q('POST'), path: Q(INGEST_PATH), data: '$', responseType: Q('text') }, nextNodes: [] })
  ];

  const server = devices.find(d => d.id === I.server);
  const store = [
    n('sub', 'Edge aggregate batches', 'deviceSubscription', {
      deviceDriverType: { id: 'server', name: 'Server', label: 'Server' },
      deviceSubscriptionType: { id: 'httpEndpoint', label: 'HTTP POST Endpoint' },
      driver: { name: 'HTTP Server', label: 'HTTP Server', id: 'HTTPServer' },
      device: { id: I.server, name: server.name, label: server.name },
      deviceGateway: { id: GW, name: GW, label: GW },
      deviceSubscription: { id: '#', name: '#', label: '#' },
      nextNodes: ['ctx'] }),
    n('ctx', 'Keep the batches', 'setContext', { transform: `{ "batches": ${PARSE_TRANSFORM} }`, nextNodes: ['any'] }),
    n('any', 'Any rows?', 'ifElse', { transform: '$count($state.context.batches.aggregates) > 0', onTrueNextNodes: ['up'], onFalseNextNodes: ['run'] }),
    n('up', `Upsert ${M.aggregate}`, 'mutate', { api: 'Application', mutation: AGG_UPSERT, variablesTransform: AGG_VARIABLES, nextNodes: ['run'] }),
    n('run', `Upsert ${M.batch}`, 'mutate', { api: 'Application', mutation: BATCH_UPSERT, variablesTransform: BATCH_VARIABLES, nextNodes: ['log'] }),
    n('log', 'Log the window', 'log', { messageTransform: LOG_TRANSFORM, level: 'Info', includeContext: false, includePayload: false, nextNodes: [] })
  ];

  const volume = [
    n('req', 'Request', 'request', { nextNodes: ['q'] }),
    n('q', 'Load the last windows', 'query', { api: 'application', query: VOLUME_QUERY, variablesTransform: VOLUME_VARIABLES, nextNodes: ['calc'] }),
    n('calc', 'Raw vs aggregated', 'transform', { transform: VOLUME_TRANSFORM, nextNodes: ['resp'] }),
    n('resp', 'Response', 'response', { responseTransform: '{ "data": $ }', nextNodes: [] })
  ];

  const backfill = [
    n('req', 'Request { windowEnds: [ISO] }', 'request', { nextNodes: ['ctx'] }),
    n('ctx', 'Aggregate each window in the historian', 'setContext', { transform: BACKFILL_TRANSFORM, nextNodes: ['any'] }),
    n('any', 'Any window with raw rows?', 'ifElse', { transform: '$count($state.context.batches) > 0', onTrueNextNodes: ['up'], onFalseNextNodes: ['resp'] }),
    n('up', `Upsert ${M.aggregate}`, 'mutate', { api: 'Application', mutation: AGG_UPSERT, variablesTransform: AGG_VARIABLES, nextNodes: ['run'] }),
    n('run', `Upsert ${M.batch}`, 'mutate', { api: 'Application', mutation: BATCH_UPSERT, variablesTransform: BATCH_VARIABLES, nextNodes: ['resp'] }),
    n('resp', 'Response', 'response', { responseTransform: BACKFILL_RESPONSE, nextNodes: [] })
  ];

  const hdr = (id, type, description) => ({ name: id, dataFlowTypeId: type, moduleId: cfg.module, active: true, logLevelId: 'Info', description });
  const flows = [
    { id: FLOW_EDGE, header: hdr(FLOW_EDGE, 'Edge', `Edge data reduction, on the gateway: every ${A.windowMinutes} minutes aggregates the last closed window of the on-prem historian's ${H.table} (10 Hz raw data) per tag with one SQL query (date_bin) (avg, min, max, first, last, stddev, samples, quality) and posts only those rows to the cloud through the ${INGEST_PATH} subscription. Run by hand with { windowEnd } to redo a window.`), nodes: edge, bindToGateway: true },
    { id: FLOW_STORE, header: hdr(FLOW_STORE, 'Integration', `Stores the edge aggregates: listens to the ${INGEST_PATH} subscription and upserts each row into ${M.aggregate} and the window's summary into ${M.batch}.`), nodes: store },
    { id: FLOW_VOLUME, header: hdr(FLOW_VOLUME, 'System', `Raw versus aggregated volume of the edge aggregation over the last N windows (${M.batch}), and what the on-prem table ${H.table} holds now. Input { windows?: ${cfg.volumeWindows} }.`), nodes: volume },
    { id: FLOW_BACKFILL, header: hdr(FLOW_BACKFILL, 'System', `Redo edge aggregation windows from the cloud (e.g. ones lost before store and forward was fixed): aggregates each window in the on-prem historian the way ${FLOW_EDGE} does, through the gateway, and upserts ${M.aggregate} and ${M.batch}. Input { windowEnds: [ISO] }. Only while the raw rows are on-prem (TTL); a window without raw rows is skipped, not stored.`), nodes: backfill },
    ingestHealthFlow(LOG)
  ];
  const moduleGroups = [{ ...cfg.moduleGroup }];
  const modules = [{ id: cfg.module, name: cfg.moduleName, description: 'Edge data reduction: aggregate high-rate historian data on the gateway, store the aggregates (sims/fuuz/historian/edge).', moduleGroupId: cfg.moduleGroup.id }];
  return { gateway: GW, moduleGroups, modules, dataModels: MODELS, devices, links, subscriptions, flows };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pkg = build();
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'fuuz-edge-aggregation.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log(`dist/fuuz-edge-aggregation.json: devices ${pkg.devices.map(d => `${d.id} [${d.deviceDriverId}]`).join(', ')}; ${pkg.subscriptions.length} subscription; flows ${pkg.flows.map(f => `${f.id} (${f.header.dataFlowTypeId})`).join(', ')}; models ${pkg.dataModels.map(m => m.dataModel.name).join(', ')}`);
}
