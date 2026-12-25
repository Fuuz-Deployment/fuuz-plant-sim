/*
 * soap.mjs: the HTTP variant of the SAP ECC package. The same six flows as the SAP RFC variant, but each function
 * module call is RFC over SOAP to the ECC's ICF service /sap/bc/soap/rfc through an HTTP Client device, which is
 * what a production ECC 6.0 offers over HTTP without add-ons. They work against the simulator now and against a
 * real ECC once its /sap/bc/soap/rfc node is active in SICF and the device points at it.
 *
 * Each flow:  request -> try -> "call" transform -> "parse" xmlToJson -> response   (catch -> fail -> response)
 *   call   builds the SOAP envelopes, calls the device (HTTPRequest) once per function module, and wraps the raw
 *          replies into one XML document: <calls><input>{json}</input><call><fn/><status/><soap-env:Envelope…/></call>…</calls>
 *          A BAPI that needs BAPI_TRANSACTION_COMMIT is followed by the commit in the same SAP session: the
 *          sap-contextid cookie of the first reply is sent with the second request.
 *          A call whose answer is lost (a timeout, a gateway error) throws, except where SAP may have saved something:
 *          the commit, and any function of the generic call flow. Those answer { ok: false, outcome: "unknown", error }.
 *   parse  turns that document into JSON (Fuuz's xmlToJson node, xml2js options as in apps/mtconnect-cnc) and its
 *          output transform shapes the flow's answer.
 */
import fs from 'node:fs';
import { reason } from '../../../tools/fuuz-reason.mjs';

const cfg = JSON.parse(fs.readFileSync(new URL('./config.json', import.meta.url), 'utf8'));

const S = cfg.soap;
export const SOAP_DEVICE = S.deviceId;
const PATH = `${S.path}?sap-client=${cfg.device.client}`;
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
const PLANT = JSON.stringify(cfg.device.plant || '1000');

/* helpers for the call transform */
export const CALL_PRELUDE = `
  $esc := function($s) { $replace($replace($replace($string($s), "&", "&amp;"), "<", "&lt;"), ">", "&gt;") };
  $x := function($n, $v) {
    $type($v) = "array" ? "<" & $n & ">" & $join([$v.("<item>" & $f($) & "</item>")]) & "</" & $n & ">"
    : $type($v) = "object" ? "<" & $n & ">" & $f($v) & "</" & $n & ">"
    : "<" & $n & ">" & $esc($v) & "</" & $n & ">"
  };
  $f := function($o) { $join([$keys($o).($x($, $lookup($o, $)))]) };
  $env := function($fn, $p) {
    "<?xml version=\\"1.0\\" encoding=\\"utf-8\\"?><soap-env:Envelope xmlns:soap-env=\\"http://schemas.xmlsoap.org/soap/envelope/\\"><soap-env:Body><urn:" & $fn
    & " xmlns:urn=\\"urn:sap-com:document:sap:rfc:functions\\">" & $f($p) & "</urn:" & $fn & "></soap-env:Body></soap-env:Envelope>"
  };
  $any := false;
  $call := function($fn, $p, $cookie) { (
    $r := $executeDeviceFunction({ "deviceId": ${JSON.stringify(SOAP_DEVICE)}, "functionId": "HTTPRequest", "functionTimeoutSeconds": ${+cfg.timeoutSeconds || 30},
      "request": { "type": "POST", "path": ${JSON.stringify(PATH)}, "headers": $cookie ? { "Cookie": $cookie } : {}, "data": $env($fn, $p), "responseType": "text" } });
    /* the HTTP Client driver answers a non-2xx status (a SOAP fault is HTTP 500) as an HttpError with the response in
       error.jse_info.response: that is an answer from SAP, not a transport failure */
    $er := $type($r.error) = "object" and $exists($r.error.jse_info.response.statusCode) ? $r.error.jse_info.response : undefined;
    $res := $exists($er) ? $er : $r.response;
    $why := $r.error and $not($exists($er)) ? ($type($r.error) = "string" ? $r.error : ($exists($r.error.message) ? $r.error.message : $string($r.error))) :
      $not($exists($res)) ? "no answer" : $res.statusCode >= 502 ? "SAP system not reachable (HTTP " & $res.statusCode & ")";
    $exists($why) ? ($contains($fn, /^BAPI_TRANSACTION_/) or $any ? { "fn": $fn, "status": 0, "body": "", "lost": $why, "cookie": $cookie } : $error($fn & ": " & $why)) : (
      $body := $type($res.body) = "string" ? $res.body : ($type($res.data) = "string" ? $res.data : $string($res.body));
      $res.statusCode = 401 ? $error($fn & ": logon failed (HTTP 401): check the device's user, password and client") : (
        $sc := $res.headers.'set-cookie';
        $ck := $type($sc) = "array" ? $sc[0] : $sc;
        { "fn": $fn, "status": $res.statusCode, "body": $body, "cookie": $ck ? $trim($substringBefore($ck, ";")) : $cookie }
      )
    )
  ) };
  /* a fault, or an E or A message in one of the function's RETURN parameters */
  $failed := function($c) { $c.status >= 500 or $count($match($c.body, /<([A-Z_]*RETURN)>[\\s\\S]*?<\\/\\1>/)[$contains(match, /<TYPE>[EA]<\\/TYPE>/)]) > 0 };
  $wrap := function($calls, $input) {
    "<calls><input>" & $esc($string($input)) & "</input>"
    & $join([$calls.("<call><fn>" & fn & "</fn><status>" & status & "</status>" & ($exists(lost) ? "<lost>" & $esc(lost) & "</lost>" : "") & $replace(body, /<\\?xml[^>]*\\?>/, "") & "</call>")])
    & "</calls>"
  };`;

/* helpers for the parse node's output transform ($ = { calls: … } from xmlToJson) */
export const PARSE_PRELUDE = `
  $in := $eval($.calls.input);
  $cs := $type($.calls.call) = "array" ? $.calls.call : [$.calls.call];
  $by := function($o, $part) { $lookup($o, $keys($o)[$contains($, $part)][0]) };
  $out := function($c) { ( $b := $by($by($c, "Envelope"), "Body"); $k := $keys($b)[0]; $contains($k, "Fault") ? undefined : $lookup($b, $k) ) };
  $fault := function($c) { ( $b := $by($by($c, "Envelope"), "Body"); $k := $keys($b)[0]; $contains($k, "Fault") ? $lookup($b, $k) : undefined ) };
  $get := function($fn) { $cs[fn = $fn][-1] };
  $rows := function($t) { $not($exists($t)) or $t = "" ? [] : ($type($t.item) = "array" ? $t.item : ($exists($t.item) ? [$t.item] : [])) };
  $bad := function($r) { $r.TYPE = "E" or $r.TYPE = "A" };
  $msgs := function($rs) { [$rs[$exists(TYPE) and TYPE != ""].{ "type": TYPE, "id": ID, "number": NUMBER, "message": MESSAGE }] };
  $faultMsg := function($c) { ( $f := $fault($c); $f ? [{ "type": "E", "id": "SOAP", "number": "", "message": $f.faultstring & ($exists($f.detail) ? ": " & $string($f.detail) : "") }] : [] ) };
  $num := function($s) { ( $t := $trim($string($s)); $t = "" ? 0 : ($substring($t, -1) = "-" ? -$number($substring($t, 0, $length($t) - 1)) : $number($t)) ) };
  $status := function($s) { [$split($string($s), " ")[$ != ""]] };
  /* every row of a function's RETURN parameters, whether structure or table */
  $returns := function($r) { [$keys($r)[$contains($, /RETURN$/)].( $t := $lookup($r, $); $exists($t.TYPE) ? $t : $rows($t) )] };
  /* the answer to a call that was lost; nothing for a lost rollback, which saves nothing */
  $lost := function() { ( $w := $cs[fn != "BAPI_TRANSACTION_ROLLBACK"].lost; $exists($w) ? { "outcome": "unknown", "error": $w[0] & ". SAP may have saved this: check SAP before you send it again" } : {} ) };`;

/* an ABAP text literal for a WHERE line: its quotes are doubled */
const LIT = `
  $lit := function($v) { "'" & $replace($string($v), "'", "''") & "'" };`;
const PAD = `
  $pad := function($v, $n) { (
    $s := $uppercase($trim($string($v)));
    $contains($s, /^[0-9]+$/) and $length($s) < $n ? $substring("000000000000000000" & $s, $length($s) + 18 - $n) : $s
  ) };`;

/* per flow: call body ($ = request payload) and parse body */
export const SOAP_WORK = {
  simsSapEccSoapCall: {
    text: 'Calls any RFC-enabled function module or BAPI on SAP ECC over RFC-SOAP (/sap/bc/soap/rfc, HTTP Client device). Input { functionName, parameters, commit? }: commit true sends BAPI_TRANSACTION_COMMIT (WAIT) in the same SAP session, or BAPI_TRANSACTION_ROLLBACK when the function reports an error. ok is false on a fault or an E or A message; a lost answer comes back as outcome unknown.',
    call: `
  $any := true;
  $fn := $uppercase($trim($string($.functionName)));
  $fn = "" ? $error("functionName is required") : (
    $a := $call($fn, $exists($.parameters) ? $.parameters : {}, undefined);
    $b := $.commit = true and $not($exists($a.lost)) ? ($failed($a)
      ? $call("BAPI_TRANSACTION_ROLLBACK", {}, $a.cookie)
      : $call("BAPI_TRANSACTION_COMMIT", { "WAIT": "X" }, $a.cookie)) : undefined;
    $wrap([$a, $b][$exists($)], $)
  )`,
    parse: `
  $a := $cs[0]; $b := $cs[1]; $r := $out($a); $ret := $returns($r); $l := $lost();
  $okA := $not($exists($a.lost) or $exists($fault($a))) and $count($ret[$bad($)]) = 0;
  $ok := $okA and $not($exists($b) and ($exists($b.lost) or $exists($fault($b)) or $bad($out($b).RETURN)));
  $merge([{ "ok": $ok, "functionName": $a.fn, "result": $r, "fault": $fault($a), "commit": $b.fn = "BAPI_TRANSACTION_COMMIT" ? $out($b).RETURN : undefined,
    "committed": $ok and $b.fn = "BAPI_TRANSACTION_COMMIT", "messages": $msgs($ret) }, $l])`
  },
  simsSapEccSoapOrderList: {
    text: 'Production orders of a plant from SAP ECC over RFC-SOAP (BAPI_PRODORD_GET_LIST). Input { plant?, material?, status? }.',
    call: `${PAD}
  $plant := $.plant ? $string($.plant) : ${PLANT};
  $p := $merge([
    { "PRODUCTION_PLANT_RANGE": [{ "SIGN": "I", "OPTION": "EQ", "LOW": $plant }], "ORDER_HEADER": [] },
    $.material ? { "MATERIAL_RANGE": [{ "SIGN": "I", "OPTION": "EQ", "LOW": $pad($.material, 18) }] } : {}
  ]);
  $wrap([$call("BAPI_PRODORD_GET_LIST", $p, undefined)], $merge([$, { "plant": $plant }]))`,
    parse: `
  $c := $cs[0]; $r := $out($c);
  $st := $in.status ? $uppercase($string($in.status)) : undefined;
  $fault($c) or $bad($r.RETURN) ? { "ok": false, "messages": $append($faultMsg($c), $msgs([$r.RETURN])) } : (
    $rows0 := [$rows($r.ORDER_HEADER).{
      "order": ORDER_NUMBER, "orderType": ORDER_TYPE, "plant": PRODUCTION_PLANT, "material": MATERIAL, "description": MATERIAL_TEXT,
      "quantity": $num(TARGET_QUANTITY), "confirmed": $num(CONFIRMED_QUANTITY), "scrap": $num(CONFIRMED_SCRAP), "delivered": $num(DELIVERED_QUANTITY), "unit": UNIT,
      "start": START_DATE, "finish": FINISH_DATE, "mrpController": MRP_CONTROLLER, "salesOrder": SALES_ORDER, "status": $status(SYSTEM_STATUS)
    }];
    $f := $st ? [$rows0[$st in status]] : $rows0;
    { "ok": true, "plant": $in.plant, "count": $count($f), "orders": $f }
  )`
  },
  simsSapEccSoapOrderDetail: {
    text: 'One production order from SAP ECC over RFC-SOAP with item, operations and components (BAPI_PRODORD_GET_DETAIL). Input { order }.',
    call: `${PAD}
  $n := $pad($.order, 12);
  $wrap([$call("BAPI_PRODORD_GET_DETAIL", { "NUMBER": $n, "ORDER_OBJECTS": { "HEADER": "X", "POSITIONS": "X", "OPERATIONS": "X", "COMPONENTS": "X" },
    "HEADER": [], "POSITION": [], "OPERATION": [], "COMPONENT": [] }, undefined)], $merge([$, { "order": $n }]))`,
    parse: `
  $c := $cs[0]; $r := $out($c); $h := $rows($r.HEADER)[0];
  $fault($c) or $bad($r.RETURN) or $not($exists($h)) ? { "ok": false, "order": $in.order, "messages": $append($faultMsg($c), $msgs([$r.RETURN])) } : {
    "ok": true, "order": $in.order, "header": $h, "status": $status($h.SYSTEM_STATUS), "item": $rows($r.POSITION)[0],
    "operations": [$rows($r.OPERATION).{
      "operation": OPERATION_NUMBER, "workCenter": WORK_CENTER, "text": DESCRIPTION, "quantity": $num(QUANTITY), "unit": UNIT,
      "yield": $num(CONFIRMED_YIELD), "scrap": $num(CONFIRMED_SCRAP), "confirmation": CONF_NO, "start": EARL_SCHED_START_DATE, "finish": EARL_SCHED_FINISH_DATE, "status": $status(SYSTEM_STATUS)
    }],
    "components": [$rows($r.COMPONENT).{
      "item": RESERVATION_ITEM, "material": MATERIAL, "description": MATERIAL_DESCRIPTION, "storageLocation": STORAGE_LOCATION,
      "required": $num(REQ_QUAN), "withdrawn": $num(WITHDRAWN_QUANTITY), "unit": BASE_UOM, "backflush": BACKFLUSH = "X", "operation": OPERATION
    }]
  }`
  },
  simsSapEccSoapStock: {
    text: 'Storage location stock from SAP ECC over RFC-SOAP (RFC_READ_TABLE on MARD). Input { plant?, material?, storageLocation? }.',
    call: `${PAD}${LIT}
  $plant := $.plant ? $string($.plant) : ${PLANT};
  $where := $append($append(["WERKS = " & $lit($plant)],
    $.material ? ["AND MATNR = " & $lit($pad($.material, 18))] : []),
    $.storageLocation ? ["AND LGORT = " & $lit($.storageLocation)] : []);
  $wrap([$call("RFC_READ_TABLE", {
    "QUERY_TABLE": "MARD", "DELIMITER": "|",
    "FIELDS": [{ "FIELDNAME": "MATNR" }, { "FIELDNAME": "LGORT" }, { "FIELDNAME": "LABST" }, { "FIELDNAME": "INSME" }, { "FIELDNAME": "SPEME" }],
    "OPTIONS": [$where.{ "TEXT": $ }], "DATA": []
  }, undefined)], $merge([$, { "plant": $plant }]))`,
    parse: `
  $c := $cs[0]; $r := $out($c);
  $fault($c) ? { "ok": false, "messages": $faultMsg($c) } : (
    $st := [$rows($r.DATA).( $v := $split(WA, "|"); {
      "material": $trim($v[0]), "storageLocation": $trim($v[1]), "unrestricted": $num($v[2]), "quality": $num($v[3]), "blocked": $num($v[4])
    } )];
    { "ok": true, "plant": $in.plant, "count": $count($st), "stock": $st }
  )`
  },
  simsSapEccSoapConfirm: {
    text: 'Confirms an operation of a production order in SAP ECC over RFC-SOAP (BAPI_PRODORDCONF_CREATE_TT, then BAPI_TRANSACTION_COMMIT or ROLLBACK in the same SAP session). Input { order, operation, yield, scrap?, final?, text?, testRun? }. A lost answer to the commit comes back as outcome unknown: check SAP before sending it again.',
    call: `${PAD}
  $test := $.testRun = true;
  $tt := {
    "ORDERID": $pad($.order, 12), "OPERATION": $pad($.operation, 4),
    "YIELD": $.yield ? $string($.yield) : "0", "SCRAP": $.scrap ? $string($.scrap) : "0",
    "FIN_CONF": $.final = true ? "X" : "", "CONF_TEXT": $.text ? $substring($string($.text), 0, 40) : ""
  };
  $a := $call("BAPI_PRODORDCONF_CREATE_TT", { "TIMETICKETS": [$tt], "TESTRUN": $test ? "X" : "", "DETAIL_RETURN": [] }, undefined);
  $b := $test ? undefined : ($failed($a)
    ? $call("BAPI_TRANSACTION_ROLLBACK", {}, $a.cookie)
    : $call("BAPI_TRANSACTION_COMMIT", { "WAIT": "X" }, $a.cookie));
  $wrap([$a, $b][$exists($)], $merge([$, { "orderId": $tt.ORDERID, "operationId": $tt.OPERATION }]))`,
    parse: `
  $a := $cs[0]; $r := $out($a); $e := $cs[1]; $er := $e ? $out($e) : undefined;
  $det := $rows($r.DETAIL_RETURN);
  $failedA := $exists($fault($a)) or $bad($r.RETURN) or $count($det[TYPE = "E" or TYPE = "A"]) > 0;
  $saved := $det[NUMBER = "100" and ID = "RU"][0];
  $ok := $not($failedA) and $not($e and ($exists($e.lost) or $exists($fault($e)) or $bad($er.RETURN)));
  $merge([{
    "ok": $ok, "testRun": $in.testRun = true, "order": $in.orderId, "operation": $in.operationId,
    "confirmation": $saved.CONF_NO, "counter": $saved.CONF_CNT,
    "messages": $append($append($faultMsg($a), $msgs($det)), $e ? $append($faultMsg($e), $msgs([$er.RETURN])) : []),
    "committed": $ok and $e.fn = "BAPI_TRANSACTION_COMMIT"
  }, $lost()])`
  },
  simsSapEccSoapGoodsReceipt: {
    text: 'Posts a goods receipt for a production order in SAP ECC over RFC-SOAP (reads the order item, BAPI_GOODSMVT_CREATE movement 101 with indicator F, then BAPI_TRANSACTION_COMMIT or ROLLBACK in the same SAP session). Input { order, quantity, storageLocation?, final?, reference? }. A lost answer to the commit comes back as outcome unknown: check SAP before sending it again.',
    call: `${PAD}
  $n := $pad($.order, 12);
  $d := $call("BAPI_PRODORD_GET_DETAIL", { "NUMBER": $n, "ORDER_OBJECTS": { "POSITIONS": "X" }, "POSITION": [] }, undefined);
  $tag := function($re) { $match($d.body, $re)[0].groups[0] };
  $mat := $tag(/<MATERIAL>([^<]*)<\\/MATERIAL>/);
  $mat ? (
    $a := $call("BAPI_GOODSMVT_CREATE", {
      "GOODSMVT_HEADER": { "PSTNG_DATE": $substring($now(), 0, 10), "REF_DOC_NO": $.reference ? $substring($string($.reference), 0, 16) : "", "HEADER_TXT": "Fuuz goods receipt" },
      "GOODSMVT_CODE": { "GM_CODE": "02" },
      "GOODSMVT_ITEM": [{
        "MATERIAL": $mat, "PLANT": $tag(/<PLANT>([^<]*)<\\/PLANT>/),
        "STGE_LOC": $.storageLocation ? $string($.storageLocation) : $tag(/<STORAGE_LOCATION>([^<]*)<\\/STORAGE_LOCATION>/),
        "MOVE_TYPE": "101", "MVT_IND": "F", "ORDERID": $n, "ENTRY_QNT": $string($.quantity), "ENTRY_UOM": $tag(/<BASE_UNIT>([^<]*)<\\/BASE_UNIT>/),
        "NO_MORE_GR": $.final = true ? "X" : ""
      }],
      "RETURN": []
    }, $d.cookie);
    $b := $failed($a) or $not($contains($a.body, /<MATERIALDOCUMENT>[0-9]/))
      ? $call("BAPI_TRANSACTION_ROLLBACK", {}, $a.cookie)
      : $call("BAPI_TRANSACTION_COMMIT", { "WAIT": "X" }, $a.cookie);
    $wrap([$d, $a, $b], $merge([$, { "orderId": $n }]))
  ) : $wrap([$d], $merge([$, { "orderId": $n }]))`,
    parse: `
  $d := $get("BAPI_PRODORD_GET_DETAIL"); $a := $get("BAPI_GOODSMVT_CREATE"); $e := $cs[2];
  $it := $rows($out($d).POSITION)[0];
  $not($exists($a)) ? { "ok": false, "order": $in.orderId, "messages": $append($faultMsg($d), $msgs([$out($d).RETURN])) } : (
    $r := $out($a); $er := $out($e);
    $failedA := $exists($fault($a)) or $count($rows($r.RETURN)[TYPE = "E" or TYPE = "A"]) > 0 or $r.MATERIALDOCUMENT = "";
    $ok := $not($failedA) and $not($exists($e.lost) or $exists($fault($e)) or $bad($er.RETURN));
    $merge([{
      "ok": $ok, "order": $in.orderId, "material": $it.MATERIAL, "quantity": $number($string($in.quantity)), "unit": $it.BASE_UNIT,
      "materialDocument": $failedA ? undefined : $r.MATERIALDOCUMENT, "year": $failedA ? undefined : $r.MATDOCUMENTYEAR,
      "messages": $append($append($faultMsg($a), $msgs($rows($r.RETURN))), $append($faultMsg($e), $msgs([$er.RETURN]))),
      "committed": $ok and $e.fn = "BAPI_TRANSACTION_COMMIT"
    }, $lost()])
  )`
  }
};

export const soapCallTransform = id => `(${CALL_PRELUDE}\n${SOAP_WORK[id].call}\n)`;
/* the catch path of a writing flow: what stopped before the commit saved nothing, anything else may have */
const BEFORE_COMMIT = '/^(BAPI_PRODORD|BAPI_GOODSMVT|functionName is required)|: logon failed/';
export const soapFailTransform = id => (SOAP_WORK[id].call.includes('BAPI_TRANSACTION_COMMIT')
  ? `( $why := ${reason('SAP did not answer')}; $merge([{ "ok": false, "error": $why }, $contains($why, ${BEFORE_COMMIT}) ? {} : { "outcome": "unknown" }]) )`
  : `{ "ok": false, "error": ${reason('SAP did not answer')} }`);
export const soapParseTransform = id => `(${PARSE_PRELUDE}\n${SOAP_WORK[id].parse}\n)`;
/* the xmlToJson node's options: the same xml2js settings apps/mtconnect-cnc/fuuz uses, no attributes in SOAP bodies */
export const XML_OPTIONS = '{ "emptyTag": \'\', "explicitCharkey": false, "trim": false, "normalizeTags": false, "normalize": false, "explicitRoot": true, "explicitArray": false, "ignoreAttrs": true, "mergeAttrs": false, "xmlns": false, "explicitChildren": false, "strict": true }';

export function soapFlow(id, moduleId) {
  const nodes = [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['try'] } },
    { id: 'try', name: 'Try SAP', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['call'], catchNextNodes: ['fail'] } },
    { id: 'call', name: 'Call SAP ECC (RFC over SOAP)', type: 'transform', logging: LOG, data: { transform: soapCallTransform(id), nextNodes: ['parse'] } },
    { id: 'parse', name: 'Parse SOAP replies', type: 'xmlToJson', logging: LOG, data: {
      inputTransform: '$', attributeKeyTransform: '"@"', charKeyTransform: '"_"', outputTransform: soapParseTransform(id),
      enableAdvancedConfiguration: true, advancedConfigurationTransform: XML_OPTIONS, nextNodes: ['resp'] } },
    { id: 'fail', name: 'SAP call failed', type: 'transform', logging: LOG, data: { transform: soapFailTransform(id), nextNodes: ['resp'] } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }
  ];
  return { id, header: { name: id, dataFlowTypeId: 'System', moduleId, active: true, logLevelId: 'Info', description: SOAP_WORK[id].text }, nodes, bindToGateway: false };
}

export function soapDevice(passwd) {
  /* a placeholder password (install --emit) stays readable instead of being base64-encoded */
  const auth = /^<.*>$/.test(passwd) ? `Basic <base64 of ${cfg.device.user}:${passwd.slice(1, -1)}>` : 'Basic ' + Buffer.from(`${cfg.device.user}:${passwd}`).toString('base64');
  return {
    id: SOAP_DEVICE, name: S.name, deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60,
    description: 'SAP ECC package, HTTP variant: RFC over SOAP (sims/apps/sap-ecc/fuuz).',
    configuration: { baseUrl: S.baseUrl, headers: { Authorization: auth, 'Content-Type': 'text/xml; charset=utf-8', Accept: 'text/xml' } }
  };
}
