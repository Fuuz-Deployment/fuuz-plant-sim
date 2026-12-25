#!/usr/bin/env node
/*
 * build.mjs: the Fuuz records of the SAP ECC package, from config.json.
 *
 *   node build.mjs            writes dist/fuuz-sap-ecc.json
 *
 *   HTTP variant (soap.mjs, runs today): device simsSapEccSoap (HTTP Client, RFC over SOAP to /sap/bc/soap/rfc) and
 *            flows simsSapEccSoapCall / OrderList / OrderDetail / Stock / Confirm / GoodsReceipt.
 *   samples  (samples.mjs) simsSapEccSampleP01… / N01…: sample BAPI calls over RFC-SOAP, positive and negative, each
 *            checking its own outcome ({ pass }); simsSapEccSampleSuite runs them all.
 *   RFC variant (left out of the package until the gateway's sapRfc driver installs: today it fails to, and a device
 *            linked to it makes the gateway reinstall drivers and resync every ~2 s, dropping the SOAP device's calls
 *            too; build({ rfc: true }) or SAP_ECC_RFC=1 puts it back):
 *   device   simsSapEcc: SAP RFC (driver sapRfc, type remoteSystemCall), bound to the gateway. Its functions are
 *            remoteSystemCallCall { functionName, parameters, options } and remoteSystemCallStatus.
 *   flows    System flows (request -> response), callable from screens, other flows or the API:
 *              simsSapEccCall          any function module: { functionName, parameters, commit? }
 *              simsSapEccOrderList     BAPI_PRODORD_GET_LIST: { plant?, material?, status? }
 *              simsSapEccOrderDetail   BAPI_PRODORD_GET_DETAIL: { order }
 *              simsSapEccStock         RFC_READ_TABLE MARD: { plant?, material?, storageLocation? }
 *              simsSapEccConfirm       BAPI_PRODORDCONF_CREATE_TT + COMMIT: { order, operation, yield, scrap?, final?, text?, testRun? }
 *              simsSapEccGoodsReceipt  BAPI_GOODSMVT_CREATE (101 for the order) + COMMIT: { order, quantity, storageLocation?, final?, reference? }
 *
 * The write flows end with BAPI_TRANSACTION_COMMIT as a second device call. With sapRfc 2026.9.1 every call is a new
 * connection, so that commit cannot see the BAPI's work (README, "The per-call connection"): they are correct
 * for a driver that keeps the connection between calls, and return the BAPI's messages either way.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { soapDevice, soapFlow, SOAP_WORK } from './soap.mjs';
import { SAMPLES, sampleFlow, suiteFlow } from './samples.mjs';
import { reason } from '../../../tools/fuuz-reason.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const cfg = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const GW = cfg.gateway;
const D = cfg.device;
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
const DESC = 'SAP ECC package (sims/apps/sap-ecc/fuuz).';
export const DEVICE = D.id;
export const CALL_FN = 'remoteSystemCallCall';

/*
 * Shared JSONata helpers, put at the top of every flow's transform:
 *   $rfc(fn, params)  one device call; the driver's result object, or an error thrown with the RFC message (a commit or
 *                     rollback without an answer: { lost: reason }, which $lost turns into outcome "unknown")
 *   $lit(v)           an ABAP text literal for a WHERE line, its quotes doubled
 *   $bad(ret)         a BAPI RETURN row that failed (TYPE E or A)
 *   $pad(v, n)        ALPHA conversion: numeric keys get their leading zeros (material 18, order 12, operation 4)
 *   $num(s)           a packed number from RFC_READ_TABLE ('  12.500 ', '3.000-')
 * The request carries functionName (what the driver reads) and remoteFunctionModuleName (what the tenant's
 * function schema marks as required).
 */
export const PRELUDE = `
  $rfc := function($fn, $p) { (
    $x := $executeDeviceFunction({ "deviceId": ${JSON.stringify(DEVICE)}, "functionId": ${JSON.stringify(CALL_FN)}, "functionTimeoutSeconds": ${+cfg.timeoutSeconds || 30},
      "request": { "functionName": $fn, "remoteFunctionModuleName": $fn, "parameters": $p, "options": {} } });
    $why := $x.error ? ($type($x.error) = "string" ? $x.error : ($exists($x.error.message) ? $x.error.message : $string($x.error)));
    $exists($why) ? ($contains($fn, /^BAPI_TRANSACTION_/) ? { "lost": $why } : $error($fn & ": " & $why)) : $x.response
  ) };
  $bad := function($r) { $r.TYPE = "E" or $r.TYPE = "A" };
  $lit := function($v) { "'" & $replace($string($v), "'", "''") & "'" };
  $lost := function($c) { $exists($c.lost) ? { "outcome": "unknown", "error": $c.lost & ". SAP may have saved this: check SAP before you send it again" } : {} };
  $pad := function($v, $n) { (
    $s := $uppercase($trim($string($v)));
    $contains($s, /^[0-9]+$/) and $length($s) < $n ? $substring("000000000000000000" & $s, $length($s) + 18 - $n) : $s
  ) };
  $num := function($s) { (
    $t := $trim($string($s));
    $t = "" ? 0 : ($substring($t, -1) = "-" ? -$number($substring($t, 0, $length($t) - 1)) : $number($t))
  ) };
  $msgs := function($rows) { [$rows[TYPE != ""].{ "type": TYPE, "id": ID, "number": NUMBER, "message": MESSAGE }] };`;

const PLANT = JSON.stringify(D.plant || '1000');

/* each flow's work, with $ = the request payload; it returns the response data */
export const WORK = {
  simsSapEccCall: {
    text: 'Calls any RFC-enabled function module or BAPI on SAP ECC through the SAP RFC device and returns the driver result. Input { functionName, parameters, commit? }: commit true sends BAPI_TRANSACTION_COMMIT (WAIT) as a second call, or BAPI_TRANSACTION_ROLLBACK when the function reports an error (ok is then false).',
    body: `
  $fn := $uppercase($trim($string($.functionName)));
  $fn = "" ? $error("functionName is required") : (
    $res := $rfc($fn, $exists($.parameters) ? $.parameters : {});
    $ret := [$keys($res)[$contains($, /RETURN$/)].$lookup($res, $)[TYPE != ""]];
    $failed := $count($ret[$bad($)]) > 0;
    $c := $.commit = true ? ($failed ? $rfc("BAPI_TRANSACTION_ROLLBACK", {}) : $rfc("BAPI_TRANSACTION_COMMIT", { "WAIT": "X" })) : undefined;
    $ok := $not($failed) and $not($exists($c.lost) or $bad($c.RETURN));
    $merge([{ "ok": $ok, "functionName": $fn, "result": $res, "commit": $failed ? undefined : $c.RETURN, "committed": $ok and $.commit = true, "messages": $msgs($ret) },
      $failed ? {} : $lost($c)])
  )`
  },
  simsSapEccOrderList: {
    text: 'Production orders of a plant from SAP ECC (BAPI_PRODORD_GET_LIST). Input { plant?, material?, status? } (status: a system status such as REL, TECO).',
    body: `
  $plant := $.plant ? $string($.plant) : ${PLANT};
  $st := $.status ? $uppercase($string($.status)) : undefined;
  $r := $rfc("BAPI_PRODORD_GET_LIST", $merge([
    { "PRODUCTION_PLANT_RANGE": [{ "SIGN": "I", "OPTION": "EQ", "LOW": $plant }] },
    $.material ? { "MATERIAL_RANGE": [{ "SIGN": "I", "OPTION": "EQ", "LOW": $pad($.material, 18) }] } : {}
  ]));
  $bad($r.RETURN) ? { "ok": false, "messages": $msgs([$r.RETURN]) } : (
    $rows := [$r.ORDER_HEADER.{
      "order": ORDER_NUMBER, "orderType": ORDER_TYPE, "plant": PRODUCTION_PLANT, "material": MATERIAL, "description": MATERIAL_TEXT,
      "quantity": $number(TARGET_QUANTITY), "confirmed": $number(CONFIRMED_QUANTITY), "scrap": $number(CONFIRMED_SCRAP), "delivered": $number(DELIVERED_QUANTITY), "unit": UNIT,
      "start": START_DATE, "finish": FINISH_DATE, "mrpController": MRP_CONTROLLER, "salesOrder": SALES_ORDER,
      "status": [$split(SYSTEM_STATUS, " ")[$ != ""]]
    }];
    $f := $st ? [$rows[$st in status]] : $rows;
    { "ok": true, "plant": $plant, "count": $count($f), "orders": $f }
  )`
  },
  simsSapEccOrderDetail: {
    text: 'One production order from SAP ECC with its item, operations and components (BAPI_PRODORD_GET_DETAIL). Input { order } (leading zeros optional).',
    body: `
  $n := $pad($.order, 12);
  $r := $rfc("BAPI_PRODORD_GET_DETAIL", { "NUMBER": $n, "ORDER_OBJECTS": { "HEADER": "X", "POSITIONS": "X", "OPERATIONS": "X", "COMPONENTS": "X" } });
  $bad($r.RETURN) or $count($r.HEADER) = 0 ? { "ok": false, "order": $n, "messages": $msgs([$r.RETURN]) } : (
    $h := $r.HEADER[0];
    {
      "ok": true, "order": $n,
      "header": $h,
      "status": [$split($h.SYSTEM_STATUS, " ")[$ != ""]],
      "item": $r.POSITION[0],
      "operations": [$r.OPERATION.{
        "operation": OPERATION_NUMBER, "workCenter": WORK_CENTER, "text": DESCRIPTION, "quantity": $number(QUANTITY), "unit": UNIT,
        "yield": $number(CONFIRMED_YIELD), "scrap": $number(CONFIRMED_SCRAP), "confirmation": CONF_NO, "start": EARL_SCHED_START_DATE, "finish": EARL_SCHED_FINISH_DATE,
        "status": [$split(SYSTEM_STATUS, " ")[$ != ""]]
      }],
      "components": [$r.COMPONENT.{
        "item": RESERVATION_ITEM, "material": MATERIAL, "description": MATERIAL_DESCRIPTION, "storageLocation": STORAGE_LOCATION,
        "required": $number(REQ_QUAN), "withdrawn": $number(WITHDRAWN_QUANTITY), "unit": BASE_UOM, "backflush": BACKFLUSH = "X", "operation": OPERATION
      }]
    }
  )`
  },
  simsSapEccStock: {
    text: 'Storage location stock from SAP ECC (RFC_READ_TABLE on MARD). Input { plant?, material?, storageLocation? }.',
    body: `
  $plant := $.plant ? $string($.plant) : ${PLANT};
  $where := $append($append(
    ["WERKS = " & $lit($plant)],
    $.material ? ["AND MATNR = " & $lit($pad($.material, 18))] : []),
    $.storageLocation ? ["AND LGORT = " & $lit($.storageLocation)] : []);
  $r := $rfc("RFC_READ_TABLE", {
    "QUERY_TABLE": "MARD", "DELIMITER": "|",
    "FIELDS": [{ "FIELDNAME": "MATNR" }, { "FIELDNAME": "LGORT" }, { "FIELDNAME": "LABST" }, { "FIELDNAME": "INSME" }, { "FIELDNAME": "SPEME" }],
    "OPTIONS": [$where.{ "TEXT": $ }]
  });
  $rows := [$r.DATA.( $c := $split(WA, "|"); {
    "material": $trim($c[0]), "storageLocation": $trim($c[1]),
    "unrestricted": $num($c[2]), "quality": $num($c[3]), "blocked": $num($c[4])
  } )];
  { "ok": true, "plant": $plant, "count": $count($rows), "stock": $rows }`
  },
  simsSapEccConfirm: {
    text: 'Confirms an operation of a production order in SAP ECC (BAPI_PRODORDCONF_CREATE_TT, then BAPI_TRANSACTION_COMMIT, or BAPI_TRANSACTION_ROLLBACK on error). Input { order, operation, yield, scrap?, final?, text?, testRun? }. The commit only takes effect if the device keeps its connection between calls.',
    body: `
  $test := $.testRun = true;
  $tt := {
    "ORDERID": $pad($.order, 12), "OPERATION": $pad($.operation, 4),
    "YIELD": $.yield ? $number($.yield) : 0, "SCRAP": $.scrap ? $number($.scrap) : 0,
    "FIN_CONF": $.final = true ? "X" : "", "CONF_TEXT": $.text ? $substring($string($.text), 0, 40) : ""
  };
  $r := $rfc("BAPI_PRODORDCONF_CREATE_TT", { "TIMETICKETS": [$tt], "TESTRUN": $test ? "X" : "" });
  $det := [$r.DETAIL_RETURN];
  $failed := $bad($r.RETURN) or $count($det[TYPE = "E" or TYPE = "A"]) > 0;
  $end := $test ? undefined : ($failed ? $rfc("BAPI_TRANSACTION_ROLLBACK", {}) : $rfc("BAPI_TRANSACTION_COMMIT", { "WAIT": "X" }));
  $saved := $det[NUMBER = "100" and ID = "RU"][0];
  $ok := $not($failed) and $not($exists($end.lost) or $bad($end.RETURN));
  $merge([{
    "ok": $ok,
    "testRun": $test,
    "order": $tt.ORDERID, "operation": $tt.OPERATION,
    "confirmation": $saved.CONF_NO, "counter": $saved.CONF_CNT,
    "messages": $append($msgs($det), $msgs([$end.RETURN])),
    "committed": $not($test) and $ok
  }, $failed ? {} : $lost($end)])`
  },
  simsSapEccGoodsReceipt: {
    text: 'Posts a goods receipt for a production order in SAP ECC (reads the order, then BAPI_GOODSMVT_CREATE movement 101 with movement indicator F, then BAPI_TRANSACTION_COMMIT). Input { order, quantity, storageLocation?, final?, reference? }. The commit only takes effect if the device keeps its connection between calls.',
    body: `
  $n := $pad($.order, 12);
  $d := $rfc("BAPI_PRODORD_GET_DETAIL", { "NUMBER": $n, "ORDER_OBJECTS": { "HEADER": "X", "POSITIONS": "X" } });
  $count($d.HEADER) = 0 ? { "ok": false, "order": $n, "messages": $msgs([$d.RETURN]) } : (
    $it := $d.POSITION[0];
    $r := $rfc("BAPI_GOODSMVT_CREATE", {
      "GOODSMVT_HEADER": { "PSTNG_DATE": $replace($substring($now(), 0, 10), "-", ""), "REF_DOC_NO": $.reference ? $substring($string($.reference), 0, 16) : "", "HEADER_TXT": "Fuuz goods receipt" },
      "GOODSMVT_CODE": { "GM_CODE": "02" },
      "GOODSMVT_ITEM": [{
        "MATERIAL": $it.MATERIAL, "PLANT": $it.PLANT, "STGE_LOC": $.storageLocation ? $string($.storageLocation) : $it.STORAGE_LOCATION,
        "MOVE_TYPE": "101", "MVT_IND": "F", "ORDERID": $n, "ENTRY_QNT": $number($.quantity), "ENTRY_UOM": $it.BASE_UNIT,
        "NO_MORE_GR": $.final = true ? "X" : ""
      }]
    });
    $failed := $count($r.RETURN[TYPE = "E" or TYPE = "A"]) > 0 or $r.MATERIALDOCUMENT = "";
    $end := $failed ? $rfc("BAPI_TRANSACTION_ROLLBACK", {}) : $rfc("BAPI_TRANSACTION_COMMIT", { "WAIT": "X" });
    $ok := $not($failed) and $not($exists($end.lost) or $bad($end.RETURN));
    $merge([{
      "ok": $ok,
      "order": $n, "material": $it.MATERIAL, "quantity": $number($.quantity), "unit": $it.BASE_UNIT,
      "materialDocument": $failed ? undefined : $r.MATERIALDOCUMENT, "year": $failed ? undefined : $r.MATDOCUMENTYEAR,
      "messages": $append($msgs([$r.RETURN]), $msgs([$end.RETURN])),
      "committed": $ok
    }, $failed ? {} : $lost($end)])
  )`
  }
};

export const transformOf = id => `(${PRELUDE}\n${WORK[id].body}\n)`;

function flow(id) {
  const nodes = [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['try'] } },
    { id: 'try', name: 'Try SAP', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['call'], catchNextNodes: ['fail'] } },
    { id: 'call', name: 'Call SAP ECC (SAP RFC device)', type: 'transform', logging: LOG, data: { transform: transformOf(id), nextNodes: ['resp'] } },
    { id: 'fail', name: 'RFC failed', type: 'transform', logging: LOG, data: { transform: `{ "ok": false, "error": ${reason('SAP did not answer')} }`, nextNodes: ['resp'] } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }
  ];
  return { id, header: { name: id, dataFlowTypeId: 'System', moduleId: cfg.module, active: true, logLevelId: 'Info', description: WORK[id].text }, nodes, bindToGateway: false };
}

export function build({ passwd = process.env.SAP_ECC_RFC_PASSWORD || 'Fuuz-Sim-1', rfc = process.env.SAP_ECC_RFC === '1' } = {}) {
  const configuration = { user: D.user, passwd, ahost: D.ashost, ashost: D.ashost, sysnr: D.sysnr, client: D.client, lang: D.lang, options: {} };
  const devices = [
    soapDevice(passwd),
    ...(rfc ? [{ id: DEVICE, name: D.name, deviceDriverId: 'sapRfc', active: true, statusSyncIntervalSeconds: 60, description: DESC, configuration }] : [])
  ];
  const links = devices.map(d => ({ id: `${GW}.${d.id}`, deviceGatewayId: GW, deviceId: d.id }));
  const flows = [...Object.keys(SOAP_WORK).map(id => soapFlow(id, cfg.module)), ...(rfc ? Object.keys(WORK).map(flow) : []),
    ...SAMPLES.map(s => sampleFlow(s.id, cfg.module)), suiteFlow(cfg.module)];
  const moduleGroups = [{ ...cfg.moduleGroup }];
  const modules = [{ id: cfg.module, name: cfg.moduleName, description: 'SAP ECC simulator: RFC over SOAP flows and samples (sims/apps/sap-ecc/fuuz).', moduleGroupId: cfg.moduleGroup.id }];
  return { gateway: GW, moduleGroups, modules, devices, links, subscriptions: [], flows };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pkg = build({ passwd: '<set SAP_ECC_RFC_PASSWORD at install>' });
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'fuuz-sap-ecc.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log(`dist/fuuz-sap-ecc.json: devices ${pkg.devices.map(d => `${d.id} [${d.deviceDriverId}]`).join(', ')}; ${pkg.flows.length} System flows: ${pkg.flows.map(f => f.id).join(', ')}`);
}
