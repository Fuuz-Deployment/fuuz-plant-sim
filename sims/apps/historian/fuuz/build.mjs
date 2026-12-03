#!/usr/bin/env node
/*
 * build.mjs: the Fuuz records of the plant historian package, from config.json.
 *
 *   node build.mjs            writes dist/fuuz-historian.json
 *
 *   device   simsHistorian: HTTP Client (baseUrl = QuestDB's HTTP port), Basic auth header. Bound to the gateway.
 *   flows    System flows (request -> try { call } catch { fail } -> response), callable from screens, flows or the API.
 *            Each "call" transform talks to QuestDB's REST API through $executeDeviceFunction(HTTPRequest):
 *              simsHistorianTags     the tag catalog: { site?, asset?, search? }
 *              simsHistorianHistory  one tag over a time range, raw or aggregated: { tag, site?, from?, to?, interval?, fill?, source?, limit? }
 *              simsHistorianLatest   the newest value of every tag: { site?, asset?, tags? }
 *              simsHistorianEvents   alarms, unplanned stops, communication losses: { site?, asset?, tag?, kind?, from?, to?, limit? }
 *              simsHistorianQuery    any read-only SQL: { query, limit? }
 *              simsHistorianWrite    values into tag_history over the line protocol: { site, tag, value, asset?, unit?, quality?, ts?, source? }
 *                                    or { site?, values: [ that, … ] }
 *
 * Reads are GET /exec?query=<SQL>: QuestDB answers { columns, dataset } (or { error, position }), which the flows turn
 * into a list of objects. Writes are POST /write with InfluxDB line protocol (204 on success). Times are ISO 8601
 * ("2026-12-01T06:00:00Z"), epoch milliseconds, or relative to now ("-8h", "-30m", "-7d").
 */
import fs from 'node:fs';
import { readConfig } from '../../../fuuz/gateway.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const cfg = readConfig(path.join(HERE, 'config.json'));
const GW = cfg.gateway;
const D = cfg.device;
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
export const DEVICE = D.id;
const Q = JSON.stringify;
const ROWS = +cfg.limits.rows || 10000, MAX = +cfg.limits.maxRows || 100000;

/*
 * Shared JSONata helpers, at the top of every call transform:
 *   $http(method, path, headers, body)  one device call -> { status, body (parsed JSON), text }; throws when the
 *                                       historian cannot be reached or refuses the logon (the flow's catch path answers)
 *   $sql(query, limit?)                 GET /exec -> { ok: true, count, rows: [ { column: value } ] } or { ok: false, status, error }
 *   $lit(s)                             a SQL string literal ('it''s')
 *   $time(v, default)                   ISO time, epoch ms or "-8h" -> ISO string (UTC)
 *   $limit(v)                           a row limit, default ${ROWS}, at most ${MAX}
 */
export const PRELUDE = String.raw`
  $http := function($method, $path, $headers, $body) { (
    $x := $executeDeviceFunction({ "deviceId": ${Q(DEVICE)}, "functionId": "HTTPRequest", "functionTimeoutSeconds": ${+cfg.timeoutSeconds || 30},
      "request": $merge([{ "type": $method, "path": $path, "headers": $headers, "responseType": "text" }, $exists($body) ? { "data": $body } : {}]) });
    $x.error ? $error($method & " " & $substringBefore($path, "?") & ": " & ($type($x.error) = "string" ? $x.error : ($exists($x.error.message) ? $x.error.message : $string($x.error)))) : (
      $res := $x.response;
      $text := $type($res.body) = "string" ? $res.body : undefined;
      $obj := $type($res.body) = "object" ? $res.body : ($exists($text) and $substring($trim($text), 0, 1) = "{" ? $eval($text) : undefined);
      $res.statusCode = 401 ? $error("the historian refused the logon (HTTP 401): check the Authorization header of device ${D.id}") :
      $res.statusCode >= 502 ? $error("historian not reachable (HTTP " & $res.statusCode & ")") :
      { "status": $res.statusCode, "body": $obj, "text": $text }
    )
  ) };
  $sql := function($q, $lim) { (
    $r := $http("GET", "/exec?query=" & $encodeUrlComponent($q) & ($exists($lim) ? "&limit=" & $string($lim) : ""), {}, undefined);
    $r.status = 200 and $not($exists($r.body.error)) ? (
      $cols := [$r.body.columns.name];
      { "ok": true, "count": $r.body.count, "rows": [$map($r.body.dataset, function($row) { $merge([$map($cols, function($c, $i) { { $c: $row[$i] } })]) })] }
    ) : { "ok": false, "status": $r.status, "error": { "message": $exists($r.body.error) ? $r.body.error : $substring($string($r.text), 0, 300), "position": $r.body.position }, "query": $q }
  ) };
  $lit := function($s) { "'" & $replace($string($s), "'", "''") & "'" };
  $str := function($v) { $exists($v) and $v != null ? $string($v) : "" };
  $time := function($v, $dflt) { (
    $s := $trim($str($v));
    $type($v) = "number" ? $fromMillis($v) :
    $s = "" ? $dflt :
    $contains($s, /^-[0-9]+[smhd]$/) ? $fromMillis($millis() - $number($substring($s, 1, $length($s) - 2)) * $lookup({ "s": 1000, "m": 60000, "h": 3600000, "d": 86400000 }, $substring($s, -1))) :
    $fromMillis($toMillis($s))
  ) };
  $limit := function($v) { $exists($v) and $v != null ? ( $n := $floor($number($v)); $n < 1 ? 1 : $n > ${MAX} ? ${MAX} : $n ) : ${ROWS} };
  $list := function($v) { $type($v) = "array" ? $v : $exists($v) and $v != null and $v != "" ? [$v] : [] };
  $in := function($col, $v) { ( $l := $list($v); $count($l) = 0 ? "" : $count($l) = 1 ? " AND " & $col & " = " & $lit($l[0]) : " AND " & $col & " IN (" & $join($l.$lit($), ", ") & ")" ) };`;

/* each flow's work, with $ = the request payload; it returns the response data */
export const WORK = {
  simsHistorianTags: {
    text: 'The historian\'s tag catalog (QuestDB table tags): site, asset, tag, unit, description, ranges, alarm limits and the simulator each tag comes from. Input { site?, asset?, search? } (search: part of the tag name, any case).',
    body: String.raw`
  $where := "1 = 1" & $in("site", $.site) & $in("asset", $.asset) & ($.search ? " AND tag ILIKE " & $lit("%" & $string($.search) & "%") : "");
  $r := $sql("SELECT site, asset, tag, unit, description, data_type, decimals, range_lo, range_hi, alarm_lo, alarm_hi, source_app, source_protocol, source_endpoint, source_address FROM tags WHERE " & $where & " ORDER BY site, tag", undefined);
  $r.ok ? { "ok": true, "count": $r.count, "tags": $r.rows } : $r`
  },
  simsHistorianHistory: {
    text: 'History of one tag from the historian (QuestDB table tag_history). Raw samples, or with interval ("15m", "1h", "1d") the average, minimum, maximum and sample count per interval (SAMPLE BY … ALIGN TO CALENDAR; fill NULL, PREV or LINEAR shows the empty intervals). Input { tag, site?, from?, to?, interval?, fill?, source?, limit? }; from / to are ISO times, epoch ms or relative ("-8h"); default the last 24 hours.',
    body: String.raw`
  $tag := $str($.tag);
  $tag = "" ? $error("tag is required") : (
    $to := $time($.to, $now());
    $from := $time($.from, $fromMillis($toMillis($to) - 86400000));
    $iv := $str($.interval);
    $fill := $uppercase($str($.fill));
    $iv != "" and $not($contains($iv, /^[0-9]+[smhdM]$/)) ? $error("interval must look like 30s, 15m, 1h or 1d") :
    $fill != "" and $not($fill in ["NULL", "PREV", "LINEAR", "NONE"]) ? $error("fill must be NULL, PREV, LINEAR or NONE") : (
      $where := "tag = " & $lit($tag) & $in("site", $.site) & $in("source", $.source) & " AND ts >= " & $lit($from) & " AND ts < " & $lit($to);
      $q := $iv != "" ?
        "SELECT ts, avg(value) AS value, min(value) AS min, max(value) AS max, count() AS samples, last(unit) AS unit FROM tag_history WHERE " & $where &
          " SAMPLE BY " & $iv & ($fill != "" ? " FILL(" & $fill & ")" : "") & " ALIGN TO CALENDAR" :
        "SELECT ts, site, value, unit, quality, source FROM tag_history WHERE " & $where & " ORDER BY ts LIMIT " & $limit($.limit);
      $r := $sql($q, undefined);
      $r.ok ? {
        "ok": true, "tag": $tag, "site": $.site ? $.site : null, "from": $from, "to": $to, "interval": $iv != "" ? $iv : null,
        "unit": ($r.rows[$exists(unit) and unit != null].unit)[0], "count": $r.count,
        "points": $iv != "" ? [$r.rows.{ "ts": ts, "value": value, "min": min, "max": max, "samples": samples }] : [$r.rows.{ "ts": ts, "site": site, "value": value, "quality": quality, "source": source }]
      } : $r
    )
  )`
  },
  simsHistorianLatest: {
    text: 'The newest value of every tag in the historian (LATEST ON ts PARTITION BY site, tag), or of some: input { site?, asset?, tags? } (tags: one name or a list).',
    body: String.raw`
  $where := "1 = 1" & $in("site", $.site) & $in("asset", $.asset) & $in("tag", $.tags);
  $r := $sql("SELECT ts, site, asset, tag, value, unit, quality, source FROM tag_history WHERE " & $where & " LATEST ON ts PARTITION BY site, tag ORDER BY site, tag", undefined);
  $r.ok ? { "ok": true, "count": $r.count, "values": $r.rows } : $r`
  },
  simsHistorianEvents: {
    text: 'Events from the historian (QuestDB table events), newest first: alarm ACTIVE / CLEARED, downtime START / END, comm LOST / RESTORED. Input { site?, asset?, tag?, kind?, state?, from?, to?, limit? }; default the last 7 days, 1000 events.',
    body: String.raw`
  $to := $time($.to, $now());
  $from := $time($.from, $fromMillis($toMillis($to) - 7 * 86400000));
  $where := "ts >= " & $lit($from) & " AND ts < " & $lit($to) & $in("site", $.site) & $in("asset", $.asset) & $in("tag", $.tag) & $in("kind", $.kind) & $in("state", $.state);
  $r := $sql("SELECT ts, site, asset, tag, kind, state, code, severity, message, value FROM events WHERE " & $where & " ORDER BY ts DESC LIMIT " & ($.limit ? $limit($.limit) : 1000), undefined);
  $r.ok ? { "ok": true, "from": $from, "to": $to, "count": $r.count, "events": $r.rows } : $r`
  },
  simsHistorianQuery: {
    text: 'Any read-only SQL on the historian (QuestDB dialect: SAMPLE BY, LATEST ON, ASOF JOIN …). Input { query, limit? }; only SELECT, WITH, SHOW, EXPLAIN and DESCRIBE, one statement. Answers { ok, count, rows }.',
    body: String.raw`
  $q := $trim($str($.query));
  $q = "" ? $error("query is required") :
  $not($contains($lowercase($q), /^(select|with|show|explain|describe|tables)\b/)) or $contains($q, ";") ? $error("only one read-only statement (SELECT, WITH, SHOW, EXPLAIN, DESCRIBE)") :
  $sql($q, $limit($.limit))`
  },
  simsHistorianWrite: {
    text: 'Writes values into the historian (tag_history) over the InfluxDB line protocol (POST /write). Input { site, tag, value, asset?, unit?, quality?, ts?, source? } or { site?, values: [ { tag, value, … } ] }; asset defaults to the part of the tag before the first "." or "/", quality to GOOD, ts to now, source to "fuuz". A value at the same ts, site and tag replaces the old one.',
    body: String.raw`
  $top := $;
  $esc := function($s) { $replace($string($s), /([\\, =])/, "\\$1") };
  $items := $exists($top.values) ? $list($top.values) : [$top];
  $line := function($v) { (
    $tag := $str($v.tag);
    $site := $v.site ? $string($v.site) : $str($top.site);
    $val := $type($v.value) = "boolean" ? ($v.value ? 1 : 0) : $type($v.value) = "number" ? $v.value : $exists($v.value) and $v.value != null and $v.value != "" ? $number($v.value) : undefined;
    $q := $uppercase($v.quality ? $string($v.quality) : ($top.quality ? $string($top.quality) : "GOOD"));
    $tag = "" ? $error("tag is required") : $site = "" ? $error("site is required (" & $tag & ")") : $not($exists($val)) ? $error("value is required (" & $tag & ")") :
    $not($q in ["GOOD", "UNCERTAIN", "BAD"]) ? $error("quality must be GOOD, UNCERTAIN or BAD") : (
      $asset := $v.asset ? $string($v.asset) : $split($tag, /[.\/]/)[0];
      $unit := $v.unit ? $string($v.unit) : $str($top.unit);
      $src := $v.source ? $string($v.source) : ($top.source ? $string($top.source) : ${Q(D.writeSource || 'fuuz')});
      $ms := $exists($v.ts) ? $toMillis($time($v.ts, undefined)) : ($exists($top.ts) ? $toMillis($time($top.ts, undefined)) : $millis());
      {
        "line": "tag_history,site=" & $esc($site) & ",asset=" & $esc($asset) & ",tag=" & $esc($tag) & ($unit != "" ? ",unit=" & $esc($unit) : "") &
          ",quality=" & $q & ",source=" & $esc($src) & " value=" & $string($val) & " " & $string($ms) & "000000",
        "row": { "ts": $fromMillis($ms), "site": $site, "asset": $asset, "tag": $tag, "value": $val, "quality": $q }
      }
    )
  ) };
  $out := [$items.$line($)];
  $count($out) = 0 ? $error("nothing to write") : (
    $r := $http("POST", "/write", { "Content-Type": "text/plain; charset=utf-8" }, $join($out.line, "\n") & "\n");
    $r.status = 204 or $r.status = 200 ? { "ok": true, "written": $count($out), "rows": [$out.row] } :
    { "ok": false, "status": $r.status, "error": { "code": $r.body.code, "message": $exists($r.body.message) ? $r.body.message : $substring($string($r.text), 0, 300), "line": $r.body.line } }
  )`
  }
};

export const transformOf = id => `(${PRELUDE}\n${WORK[id].body}\n)`;
export const FAIL_TRANSFORM = '{ "ok": false, "error": $type($) = "string" ? $ : ($exists($.message) ? $.message : $string($)) }';

function flow(id) {
  const nodes = [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['try'] } },
    { id: 'try', name: 'Try historian', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['call'], catchNextNodes: ['fail'] } },
    { id: 'call', name: 'Call the historian (QuestDB REST)', type: 'transform', logging: LOG, data: { transform: transformOf(id), nextNodes: ['resp'] } },
    { id: 'fail', name: 'Historian call failed', type: 'transform', logging: LOG, data: { transform: FAIL_TRANSFORM, nextNodes: ['resp'] } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }
  ];
  return { id, header: { name: id, dataFlowTypeId: 'System', moduleId: cfg.module, active: true, logLevelId: 'Info', description: WORK[id].text }, nodes, bindToGateway: false };
}

export function device(passwd) {
  /* a placeholder password stays readable instead of being base64-encoded */
  const auth = /^<.*>$/.test(passwd) ? `Basic <base64 of ${D.user}:${passwd.slice(1, -1)}>` : 'Basic ' + Buffer.from(`${D.user}:${passwd}`).toString('base64');
  return {
    id: DEVICE, name: D.name, deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60,
    description: 'Plant historian package: QuestDB REST API (/exec SQL, /write line protocol) over HTTP (sims/apps/historian/fuuz).',
    configuration: { baseUrl: D.baseUrl, headers: { Authorization: auth, Accept: 'application/json' } }
  };
}

export function build({ passwd = process.env.HISTORIAN_PASSWORD || 'quest' } = {}) {
  const devices = [device(passwd)];
  const links = devices.map(d => ({ id: `${GW}.${d.id}`, deviceGatewayId: GW, deviceId: d.id }));
  const flows = Object.keys(WORK).map(flow);
  const moduleGroups = [{ ...cfg.moduleGroup }];
  const modules = [{ id: cfg.module, name: cfg.moduleName, description: 'Plant historian simulator: QuestDB REST flows (sims/apps/historian/fuuz).', moduleGroupId: cfg.moduleGroup.id }];
  return { gateway: GW, moduleGroups, modules, devices, links, subscriptions: [], flows };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pkg = build({ passwd: '<set HISTORIAN_PASSWORD at install>' });
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'fuuz-historian.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log(`dist/fuuz-historian.json: devices ${pkg.devices.map(d => `${d.id} [${d.deviceDriverId}]`).join(', ')}; ${pkg.flows.length} System flows`);
}
