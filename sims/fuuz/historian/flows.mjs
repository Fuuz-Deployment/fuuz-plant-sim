/* Copied from Fuuz-Deployment/factory-sim-historian fuuz/flows.mjs (the InfluxDB 3 version, PR #5), unchanged below
   this line: the package Plant Sim Historian 0.2.0 carries these flows. Change them there and copy them here. */
/*
 * The Fuuz package's flows for the InfluxDB historian: what fuuz/influx-package.mjs writes into the package
 * (Plant Sim Historian), and what test/flows.mjs runs against a real InfluxDB.
 *
 *   device   simsHistorian: HTTP Client, baseUrl = the historian's InfluxDB (http://host.docker.internal:9124 from the
 *            Fuuz gateway), no logon (the historian's InfluxDB runs without authentication; sim only).
 *   flows    System flows (request -> try { call } catch { fail } -> response), callable from screens, flows or the API.
 *            Each "call" transform talks to the InfluxDB 3 HTTP API through $executeDeviceFunction(HTTPRequest):
 *              simsHistorianTags     the tag catalog: { site?, asset?, search? }
 *              simsHistorianHistory  one tag over a time range, raw or aggregated: { tag, site?, from?, to?, interval?, fill?, source?, limit? }
 *              simsHistorianLatest   the newest value of every tag: { site?, asset?, tags?, from? }
 *              simsHistorianEvents   alarms, unplanned stops, communication losses: { site?, asset?, tag?, kind?, state?, from?, to?, limit? }
 *              simsHistorianQuery    any read-only SQL: { query, database?, limit? }
 *              simsHistorianWrite    values into tag_history over the line protocol: { site, tag, value, asset?, unit?, quality?, ts?, source? }
 *                                    or { site?, values: [ that, … ] }
 *
 * Reads are GET /api/v3/query_sql?db=…&format=json&q=<SQL>: InfluxDB answers a JSON array of rows (columns that are
 * null are left out of a row; the flows put them back as null) or, on an error, HTTP 400 / 404 with the message.
 * Writes are POST /api/v3/write_lp?db=historian&precision=nanosecond (204 on success). Times in are ISO 8601
 * ("2026-12-01T06:00:00Z"), epoch milliseconds, or relative to now ("-8h", "-30m", "-7d"); times out are ISO 8601 UTC.
 * The flows answer in the same shapes as the QuestDB version of the package (0.1.0), so screens and flows that call
 * them keep working.
 */

export const DEVICE = 'simsHistorian';
export const DB = 'historian', CATALOG_DB = 'historian_catalog';
const Q = JSON.stringify;
const ROWS = 10000, MAX = 100000, TIMEOUT = 30;

export const DEVICE_NAME = 'sims: plant historian (InfluxDB 3 HTTP API, HTTP Client)';
export const DEVICE_DESCRIPTION = 'Plant historian package: the InfluxDB 3 HTTP API (/api/v3/query_sql SQL, /api/v3/write_lp line protocol) over HTTP. The historian\'s InfluxDB runs without a logon (sim only).';
export const MODULE_DESCRIPTION = 'Plant historian simulator: InfluxDB 3 HTTP API flows (factory-sim-historian fuuz/).';
export const CALL_NODE_NAME = 'Call the historian (InfluxDB HTTP API)';

/*
 * Shared JSONata helpers, at the top of every call transform:
 *   $http(method, path, headers, body)  one device call -> { status, body (parsed JSON), text }; throws when the
 *                                       historian cannot be reached or refuses the request (the flow's catch path answers)
 *   $sql(db, query, cols?)              GET /api/v3/query_sql -> { ok: true, count, rows } or { ok: false, status, error, query };
 *                                       with cols, every row has exactly those columns (null where InfluxDB left one out)
 *   $lit(s)                             a SQL string literal ('it''s')
 *   $time(v, default)                   ISO time, epoch ms or "-8h" -> ISO string (UTC)
 *   $z(t)                               an InfluxDB time ("2026-11-24T00:00:00") as ISO UTC ("…Z")
 *   $limit(v)                           a row limit, default ${ROWS}, at most ${MAX}
 *   $cap(query, n)                      the query, answering at most n rows
 */
export const PRELUDE = String.raw`
  $http := function($method, $path, $headers, $body) { (
    $x := $executeDeviceFunction({ "deviceId": ${Q(DEVICE)}, "functionId": "HTTPRequest", "functionTimeoutSeconds": ${TIMEOUT},
      "request": $merge([{ "type": $method, "path": $path, "headers": $headers, "responseType": "text" }, $exists($body) ? { "data": $body } : {}]) });
    $x.error ? $error($method & " " & $substringBefore($path, "?") & ": " & ($type($x.error) = "string" ? $x.error : ($exists($x.error.message) ? $x.error.message : $string($x.error)))) : (
      $res := $x.response;
      $text := $type($res.body) = "string" ? $res.body : undefined;
      $first := $exists($text) ? $substring($trim($text), 0, 1) : "";
      $obj := $type($res.body) in ["object", "array"] ? $res.body : ($first = "{" or $first = "[" ? $eval($text) : undefined);
      $res.statusCode = 401 or $res.statusCode = 403 ? $error("the historian refused the request (HTTP " & $res.statusCode & "): its InfluxDB wants a token; put Authorization: Bearer <token> in the headers of device ${DEVICE}") :
      $res.statusCode >= 502 ? $error("historian not reachable (HTTP " & $res.statusCode & ")") :
      { "status": $res.statusCode, "body": $obj, "text": $text }
    )
  ) };
  $z := function($t) { $type($t) = "string" and $not($contains($t, /(Z|[+-][0-9][0-9]:[0-9][0-9])$/)) ? $t & "Z" : $t };
  $fix := function($row, $cols) { (
    $r := $exists($cols) ? $merge($map($cols, function($c) { { $c: $exists($lookup($row, $c)) ? $lookup($row, $c) : null } })) : $row;
    $merge([$r, $exists($lookup($r, "ts")) ? { "ts": $z($lookup($r, "ts")) } : {}, $exists($lookup($r, "time")) ? { "time": $z($lookup($r, "time")) } : {}])
  ) };
  $sql := function($db, $q, $cols) { (
    $r := $http("GET", "/api/v3/query_sql?db=" & $encodeUrlComponent($db) & "&format=json&q=" & $encodeUrlComponent($q), {}, undefined);
    $r.status = 200 and $type($r.body) = "array" ? (
      $rows := [$map($r.body, function($row) { $fix($row, $cols) })];
      { "ok": true, "count": $count($rows), "rows": $rows }
    ) : $r.status = 200 and $not($exists($r.body)) ? { "ok": true, "count": 0, "rows": [] } :
    { "ok": false, "status": $r.status, "error": { "message": $exists($r.body.error) ? $r.body.error : $substring($string($r.text), 0, 500) }, "query": $q }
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
  /* $q with its rows limited by InfluxDB; a query with a LIMIT of its own keeps it, inside */
  $cap := function($q, $n) { $contains($q, /\blimit\b[^\x29']*$/i) ? "SELECT * FROM (" & $q & "\n) AS q LIMIT " & $n : $q & "\nLIMIT " & $n };
  $limit := function($v) { $exists($v) and $v != null ? ( $n := $floor($number($v)); $n < 1 ? 1 : $n > ${MAX} ? ${MAX} : $n ) : ${ROWS} };
  $list := function($v) { $type($v) = "array" ? $v : $exists($v) and $v != null and $v != "" ? [$v] : [] };
  $in := function($col, $v) { ( $l := $list($v); $count($l) = 0 ? "" : $count($l) = 1 ? " AND " & $col & " = " & $lit($l[0]) : " AND " & $col & " IN (" & $join($l.$lit($), ", ") & ")" ) };`;

const TAG_COLS = ['site', 'asset', 'tag', 'unit', 'description', 'data_type', 'decimals', 'range_lo', 'range_hi', 'alarm_lo', 'alarm_hi', 'source_app', 'source_protocol', 'source_endpoint', 'source_address'];

/* each flow's work, with $ = the request payload; it returns the response data */
export const WORK = {
  simsHistorianTags: {
    text: `The historian's tag catalog (InfluxDB database ${CATALOG_DB}, table tags): site, asset, tag, unit, description, ranges, alarm limits and the simulator each tag comes from. Input { site?, asset?, search? } (search: part of the tag name, any case).`,
    body: String.raw`
  $where := "1 = 1" & $in("site", $.site) & $in("asset", $.asset) & ($.search ? " AND tag ILIKE " & $lit("%" & $string($.search) & "%") : "");
  $r := $sql(${Q(CATALOG_DB)}, "SELECT ${TAG_COLS.join(', ')} FROM tags WHERE " & $where & " ORDER BY site, tag", ${Q(TAG_COLS)});
  $r.ok ? { "ok": true, "count": $r.count, "tags": $r.rows } : $r`
  },
  simsHistorianHistory: {
    text: 'History of one tag from the historian (InfluxDB table tag_history). Raw samples, or with interval ("15m", "1h", "1d") the average, minimum, maximum and sample count per interval (date_bin on the UTC calendar; fill NULL, PREV or LINEAR shows the empty intervals, date_bin_gapfill). Input { tag, site?, from?, to?, interval?, fill?, source?, limit? }; from / to are ISO times, epoch ms or relative ("-8h"); default the last 24 hours. At most limit rows (default 10000 raw samples or 100000 intervals); limitReached says there may be more.',
    body: String.raw`
  $tag := $str($.tag);
  $tag = "" ? $error("tag is required") : (
    $to := $time($.to, $now());
    $from := $time($.from, $fromMillis($toMillis($to) - 86400000));
    $iv := $str($.interval);
    $fill := $uppercase($str($.fill));
    $iv != "" and $not($contains($iv, /^[1-9][0-9]*[smhd]$/)) ? $error("interval must look like 30s, 15m, 1h or 1d") :
    $fill != "" and $not($fill in ["NULL", "PREV", "LINEAR", "NONE"]) ? $error("fill must be NULL, PREV, LINEAR or NONE") : (
      $where := "tag = " & $lit($tag) & $in("site", $.site) & $in("source", $.source) & " AND time >= " & $lit($from) & " AND time < " & $lit($to);
      $span := "INTERVAL '" & $substring($iv, 0, $length($iv) - 1) & " " & $lookup({ "s": "seconds", "m": "minutes", "h": "hours", "d": "days" }, $substring($iv, -1)) & "'";
      $gap := $fill != "" and $fill != "NONE";
      $agg := function($f) { $fill = "PREV" ? "locf(" & $f & ")" : $fill = "LINEAR" ? "interpolate(" & $f & ")" : $f };
      $n := $iv != "" and $not($exists($.limit) and $.limit != null) ? ${MAX} : $limit($.limit);
      /* fill makes a row for every interval, with samples or without */
      $steps := $iv = "" ? 0 : $ceil(($toMillis($to) - $toMillis($from)) / ($number($substring($iv, 0, $length($iv) - 1)) * $lookup({ "s": 1000, "m": 60000, "h": 3600000, "d": 86400000 }, $substring($iv, -1))));
      $q := $gap and $steps > ${MAX} ? $error("too many intervals (" & $string($steps) & ", at most ${MAX}): use a longer interval or a shorter time range") : $iv != "" ?
        "SELECT " & ($gap ? "date_bin_gapfill(" : "date_bin(") & $span & ", time) AS ts, " & $agg("avg(value)") & " AS value, " & $agg("min(value)") & " AS min, " &
          $agg("max(value)") & " AS max, count(value) AS samples, last_value(unit ORDER BY time) AS unit FROM tag_history WHERE " & $where & " GROUP BY 1 ORDER BY 1 LIMIT " & $n :
        "SELECT time AS ts, site, value, unit, quality, source FROM tag_history WHERE " & $where & " ORDER BY time LIMIT " & $n;
      $r := $sql(${Q(DB)}, $q, $iv != "" ? ["ts", "value", "min", "max", "samples", "unit"] : ["ts", "site", "value", "unit", "quality", "source"]);
      $r.ok ? {
        "ok": true, "tag": $tag, "site": $.site ? $.site : null, "from": $from, "to": $to, "interval": $iv != "" ? $iv : null,
        "unit": ($r.rows[$exists(unit) and unit != null].unit)[0], "count": $r.count, "limitReached": $r.count >= $n,
        "points": $iv != "" ? [$r.rows.{ "ts": ts, "value": value, "min": min, "max": max, "samples": samples }] : [$r.rows.{ "ts": ts, "site": site, "value": value, "quality": quality, "source": source }]
      } : $r
    )
  )`
  },
  simsHistorianLatest: {
    text: 'The newest value of every tag in the historian (InfluxDB table tag_history, SELECT DISTINCT ON (site, tag) … ORDER BY site, tag, time DESC), or of some: input { site?, asset?, tags?, from? } (tags: one name or a list; from: only values since then, an ISO time, epoch ms or "-8h", so a historian that keeps a long history reads only that part).',
    body: String.raw`
  $where := "1 = 1" & $in("site", $.site) & $in("asset", $.asset) & $in("tag", $.tags) & ($.from ? " AND time >= " & $lit($time($.from, undefined)) : "");
  $r := $sql(${Q(DB)}, "SELECT DISTINCT ON (site, tag) time AS ts, site, asset, tag, value, unit, quality, source FROM tag_history WHERE " & $where & " ORDER BY site, tag, time DESC",
    ["ts", "site", "asset", "tag", "value", "unit", "quality", "source"]);
  $r.ok ? { "ok": true, "count": $r.count, "values": $r.rows } : $r`
  },
  simsHistorianEvents: {
    text: 'Events from the historian (InfluxDB table events), newest first: alarm ACTIVE / CLEARED, downtime START / END, comm LOST / RESTORED. Input { site?, asset?, tag?, kind?, state?, from?, to?, limit? }; default the last 7 days, 1000 events.',
    body: String.raw`
  $to := $time($.to, $now());
  $from := $time($.from, $fromMillis($toMillis($to) - 7 * 86400000));
  $where := "time >= " & $lit($from) & " AND time < " & $lit($to) & $in("site", $.site) & $in("asset", $.asset) & $in("tag", $.tag) & $in("kind", $.kind) & $in("state", $.state);
  $r := $sql(${Q(DB)}, "SELECT time AS ts, site, asset, tag, kind, state, code, severity, message, value FROM events WHERE " & $where & " ORDER BY time DESC LIMIT " & ($.limit ? $limit($.limit) : 1000),
    ["ts", "site", "asset", "tag", "kind", "state", "code", "severity", "message", "value"]);
  $r.ok ? { "ok": true, "from": $from, "to": $to, "count": $r.count, "events": $r.rows } : $r`
  },
  simsHistorianQuery: {
    text: `Any read-only SQL on the historian (InfluxDB 3 SQL, the Apache DataFusion dialect: date_bin, date_bin_gapfill, DISTINCT ON, window functions …; the time column is time). Input { query, database?, limit? }; database ${DB} (tag_history, events; the default), ${CATALOG_DB} (tags) or historian_raw (tag_raw); only SELECT, WITH, SHOW, EXPLAIN and DESCRIBE, one statement. Answers { ok, count, total, rows }: at most limit rows (default 10000), limited by InfluxDB; total is how many the query has.`,
    body: String.raw`
  $q := $trim($str($.query));
  $db := $.database ? $string($.database) : ${Q(DB)};
  $q = "" ? $error("query is required") :
  $not($contains($lowercase($q), /^(select|with|show|explain|describe)\b/)) or $contains($q, ";") ? $error("only one read-only statement (SELECT, WITH, SHOW, EXPLAIN, DESCRIBE)") : (
    $lim := $limit($.limit);
    $rows := $contains($lowercase($q), /^(select|with)\b/);
    $r := $sql($db, $rows ? $cap($q, $lim + 1) : $q, undefined);
    $more := $r.count > $lim;
    $r.ok ? { "ok": true, "count": $more ? $lim : $r.count,
      "total": $more and $rows ? $sql($db, "SELECT count(*) AS n FROM (" & $q & "\n) AS q", undefined).rows[0].n : $r.count,
      "rows": $more ? [$r.rows[[0..($lim - 1)]]] : $r.rows } : $merge([$r, { "query": $q }])
  )`
  },
  simsHistorianWrite: {
    text: 'Writes values into the historian (InfluxDB table tag_history) over the line protocol (POST /api/v3/write_lp). Input { site, tag, value, asset?, unit?, quality?, ts?, source? } or { site?, values: [ { tag, value, … } ] }; asset defaults to the part of the tag before the first "." or "/", quality to GOOD, ts to now, source to "fuuz". A value at the same ts, site, asset and tag replaces the old one.',
    body: String.raw`
  $top := $;
  $flat := function($s) { $replace($string($s), /[\r\n]+/, " ") };
  $esc := function($s) { $replace($flat($s), /([\\, =])/, "\\$1") };
  $qs := function($s) { "\"" & $replace($flat($s), /([\\"])/, "\\$1") & "\"" };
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
      $src := $v.source ? $string($v.source) : ($top.source ? $string($top.source) : "fuuz");
      $ms := $v.ts != null ? $toMillis($time($v.ts, undefined)) : ($top.ts != null ? $toMillis($time($top.ts, undefined)) : $millis());
      {
        "line": "tag_history,site=" & $esc($site) & ",asset=" & $esc($asset) & ",tag=" & $esc($tag) & " value=" & $string($val) &
          ($unit != "" ? ",unit=" & $qs($unit) : "") & ",quality=" & $qs($q) & ",source=" & $qs($src) & " " & $string($ms) & "000000",
        "row": { "ts": $fromMillis($ms), "site": $site, "asset": $asset, "tag": $tag, "value": $val, "quality": $q }
      }
    )
  ) };
  $out := [$items.$line($)];
  $count($out) = 0 ? $error("nothing to write") : (
    $r := $http("POST", "/api/v3/write_lp?db=${DB}&precision=nanosecond", { "Content-Type": "text/plain; charset=utf-8" }, $join($out.line, "\n") & "\n");
    $r.status = 204 or $r.status = 200 ? { "ok": true, "written": $count($out), "rows": [$out.row] } :
    { "ok": false, "status": $r.status, "error": { "message": ($exists($r.body.error) ? $r.body.error : $substring($string($r.text), 0, 300)) & ($exists($r.body.data) ? ": " & $join($r.body.data.error_message, "; ") : ""), "line": $r.body.data[0].line_number } }
  )`
  }
};

export const transformOf = id => `(${PRELUDE}\n${WORK[id].body}\n)`;
/* the catch branch gets the data the flow stopped at; the error itself is in $state.lastError */
export const FAIL_TRANSFORM = '{ "ok": false, "error": $type($state.lastError.message) = "string" ? $state.lastError.message : "the historian did not answer" }';

/* the HTTP Client device's configuration: no Authorization header (the historian's InfluxDB runs without a logon) */
export const deviceConfiguration = baseUrl => ({ baseUrl, headers: { Accept: 'application/json' } });
