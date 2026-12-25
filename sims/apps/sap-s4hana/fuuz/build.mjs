#!/usr/bin/env node
/*
 * build.mjs: the Fuuz records of the SAP S/4HANA package, from config.json.
 *
 *   node build.mjs            writes dist/fuuz-sap-s4hana.json
 *
 *   device   simsSapS4: HTTP Client (baseUrl = the system's ICM port), Basic auth and JSON headers. Bound to the gateway.
 *   flows    System flows (request -> try { call } catch { fail } -> response), callable from screens, flows or the API.
 *            Each "call" transform talks OData V2 through $executeDeviceFunction(HTTPRequest):
 *              simsSapS4Get                   any GET: { service, path }                                   -> { ok, status, data }
 *              simsSapS4OrderList             A_ProductionOrder_2: { plant?, material?, status? }
 *              simsSapS4OrderDetail           A_ProductionOrder_2 + item, operations, status: { order }
 *              simsSapS4Stock                 A_MatlStkInAcctMod: { plant?, material?, storageLocation? }
 *              simsSapS4Confirm               POST ProdnOrdConf2: { order, operation, yield, scrap?, final?, text?, noGoodsMovements? }
 *              simsSapS4GoodsMovement         POST A_MaterialDocumentHeader (deep insert): { movementType, material, quantity,
 *                                             storageLocation, plant?, order?, receivingStorageLocation?, costCenter?, unit? }
 *                                             or { code?, items: [ that, … ] }; headerText?, reference?
 *              simsSapS4WarehouseTaskCreate   POST WarehouseTask: { product, quantity, sourceBin, destinationBin, delivery?,
 *                                             deliveryItem?, processType?, warehouse?, confirm? } (confirm true: ConfirmWarehouseTaskExact)
 *              simsSapS4WarehouseTaskConfirm  ConfirmWarehouseTaskExact, or ConfirmWarehouseTaskProduct when quantity,
 *                                             destinationBin or exceptionCode is given: { task, item?, warehouse?, … }
 *              simsSapS4PostGoodsIssue        PostGoodsIssue on an outbound delivery: { delivery }
 *   samples  (samples.mjs) simsSapS4SampleP01… / N01…, each checking its own outcome; simsSapS4SampleSuite runs them all.
 *
 * Changes go the way SAP Gateway wants them: GET the service root with x-csrf-token: Fetch, then send the token and the
 * session cookie with the POST. An SAP error answers { ok: false, status, error: { code, message, details } }; warnings
 * of a successful change (the sap-message header) come back as messages. A POST whose answer is lost (a timeout, a
 * gateway error) answers { ok: false, outcome: "unknown", error }: SAP may have posted it.
 */
import fs from 'node:fs';
import { readConfig } from '../../../fuuz/gateway.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SAMPLES, sampleFlow, suiteFlow } from './samples.mjs';
import { reason } from '../../../tools/fuuz-reason.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const cfg = readConfig(path.join(HERE, 'config.json'));
const GW = cfg.gateway;
const D = cfg.device;
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
export const DEVICE = D.id;
const Q = JSON.stringify;
const PLANT = Q(D.plant || '1000');
const WH = Q(D.warehouse || '1010');
export const SRV = {
  PO: 'API_PRODUCTION_ORDER_2_SRV', CONF: 'API_PROD_ORDER_CONFIRMATION_2_SRV', STOCK: 'API_MATERIAL_STOCK_SRV', MD: 'API_MATERIAL_DOCUMENT_SRV',
  WT: 'API_WAREHOUSE_ORDER_TASK', DLV: 'API_OUTBOUND_DELIVERY_SRV'
};

/*
 * Shared JSONata helpers, at the top of every call transform:
 *   $http(method, path, headers, body)  one device call -> { status, headers, body (parsed JSON), text }; throws when SAP
 *                                       cannot be reached or the logon fails (the flow's catch path answers), except for a
 *                                       POST without an answer: { lost: reason }, because SAP may have posted it
 *   $get(service, rest)                 GET <root><service><rest> with sap-client
 *   $csrf(service)                      { token, cookie } from a token fetch on the service root
 *   $post(service, rest, body, session) POST with the token and the cookie
 *   $fail(r)                            { ok: false, status, error } from an SAP error body; outcome "unknown" for a lost answer
 *   $lit(v)                             an OData string literal, its quotes doubled; $enc($lit(v)) in a URL
 *   $warn(r)                            the sap-message header as a list of messages
 *   $num, $date                         Edm.Decimal string -> number, /Date(ms)/ -> YYYY-MM-DD
 */
export const PRELUDE = `
  $hdr := function($h, $n) { ( $v := $lookup($h, $n); $type($v) = "array" ? $v[0] : $v ) };
  $http := function($method, $path, $headers, $body) { (
    $x := $executeDeviceFunction({ "deviceId": ${Q(DEVICE)}, "functionId": "HTTPRequest", "functionTimeoutSeconds": ${+cfg.timeoutSeconds || 30},
      "request": $merge([{ "type": $method, "path": $path, "headers": $headers, "responseType": "text" }, $exists($body) ? { "data": $string($body) } : {}]) });
    /* the HTTP Client driver answers a non-2xx status as an HttpError with the response in error.jse_info.response */
    $er := $type($x.error) = "object" and $exists($x.error.jse_info.response.statusCode) ? $x.error.jse_info.response : undefined;
    $res := $exists($er) ? $er : $x.response;
    $why := $x.error and $not($exists($er)) ? ($type($x.error) = "string" ? $x.error : ($exists($x.error.message) ? $x.error.message : $string($x.error))) :
      $not($exists($res)) ? "no answer" : $res.statusCode >= 502 ? "SAP system not reachable (HTTP " & $res.statusCode & ")";
    $exists($why) ? ($method = "POST" ? { "lost": $why } : $error($method & " " & $path & ": " & $why)) : (
      $text := $type($res.body) = "string" ? $res.body : ($type($res.data) = "string" ? $res.data : undefined);
      $obj := $type($res.body) = "object" ? $res.body : ($type($res.data) = "object" ? $res.data :
        ($exists($text) and $substring($trim($text), 0, 1) = "{" ? $eval($text) : undefined));
      $res.statusCode = 401 ? $error("logon failed (HTTP 401): check the device's user, password and client") :
      { "status": $res.statusCode, "headers": $res.headers, "body": $obj, "text": $text }
    )
  ) };
  $url := function($svc, $rest) { ${Q(D.root)} & $svc & $rest & ($contains($rest, "?") ? "&" : "?") & "sap-client=${D.client}" };
  $get := function($svc, $rest) { $http("GET", $url($svc, $rest), {}, undefined) };
  $csrf := function($svc) { (
    $t := $http("GET", $url($svc, "/"), { "x-csrf-token": "Fetch" }, undefined);
    $sc := $lookup($t.headers, "set-cookie");
    { "token": $hdr($t.headers, "x-csrf-token"), "cookie": $join([($type($sc) = "array" ? $sc : [$sc]).$trim($substringBefore($, ";"))], "; ") }
  ) };
  $post := function($svc, $rest, $body, $s) { (
    $s := $exists($s) ? $s : $csrf($svc);
    $http("POST", $url($svc, $rest), $merge([{ "x-csrf-token": $s.token, "Content-Type": "application/json" }, $s.cookie ? { "Cookie": $s.cookie } : {}]), $body)
  ) };
  $okr := function($r) { $r.status >= 200 and $r.status < 300 };
  $fail := function($r) { $exists($r.lost) ? { "ok": false, "outcome": "unknown", "error": $r.lost & ". SAP may have posted this: check SAP before you send it again" } : { "ok": false, "status": $r.status, "error": $exists($r.body.error) ? {
    "code": $r.body.error.code, "message": $r.body.error.message.value,
    "details": [$r.body.error.innererror.errordetails[code != $r.body.error.code or message != $r.body.error.message.value].{ "code": code, "message": message, "severity": severity, "target": target }]
  } : { "code": "HTTP " & $r.status, "message": $substring($string($r.text), 0, 300) } } };
  $warn := function($r) { ( $m := $hdr($r.headers, "sap-message"); $exists($m) and $m != "" ? ( $o := $eval($m); [$append([$o], $o.details).{ "code": code, "message": message, "severity": severity }] ) : [] ) };
  $num := function($v) { $exists($v) and $v != null and $v != "" ? $number($v) : 0 };
  $date := function($v) { $type($v) = "string" and $contains($v, "/Date(") ? $substring($fromMillis($number($match($v, /-?[0-9]+/)[0].match)), 0, 10) : null };
  $enc := $encodeUrlComponent;
  $lit := function($v) { "'" & $replace($string($v), "'", "''") & "'" };
  $str := function($v) { $exists($v) and $v != null ? $string($v) : "" };`;

/* each flow's work, with $ = the request payload; it returns the response data */
export const WORK = {
  simsSapS4Get: {
    text: 'Reads anything from SAP S/4HANA over OData V2 (HTTP Client device). Input { service, path } (path: entity set or key with query options, e.g. "/A_Product(\'100001\')?$expand=to_Plant").',
    body: `
  $svc := $str($.service); $p := $str($.path);
  $svc = "" ? $error("service is required") : (
    $r := $get($svc, $substring($p, 0, 1) = "/" ? $p : "/" & $p);
    $okr($r) ? { "ok": true, "status": $r.status, "data": $r.body.d } : $fail($r)
  )`
  },
  simsSapS4OrderList: {
    text: 'Production orders of a plant from SAP S/4HANA (API_PRODUCTION_ORDER_2_SRV, A_ProductionOrder_2 with its system status). Input { plant?, material?, status? } (status: REL, CRTD, TECO, …).',
    body: `
  $plant := $.plant ? $string($.plant) : ${PLANT};
  $f := "ProductionPlant eq " & $lit($plant) & ($.material ? " and Material eq " & $lit($.material) : "");
  $r := $get("${SRV.PO}", "/A_ProductionOrder_2?$filter=" & $enc($f) & "&$expand=to_ProductionOrderStatus&$orderby=ManufacturingOrder");
  $okr($r) ? (
    $st := $.status ? $uppercase($string($.status)) : undefined;
    $rows := [$r.body.d.results.{
      "order": ManufacturingOrder, "orderType": ManufacturingOrderType, "plant": ProductionPlant, "material": Material,
      "quantity": $num(TotalQuantity), "confirmed": $num(MfgOrderConfirmedYieldQty), "unit": ProductionUnit,
      "start": $date(MfgOrderPlannedStartDate), "finish": $date(MfgOrderPlannedEndDate), "mrpController": MRPController, "salesOrder": SalesOrder,
      "status": [to_ProductionOrderStatus.results[IsUserStatus = false].StatusShortName]
    }];
    $sel := $st ? [$rows[$st in status]] : $rows;
    { "ok": true, "plant": $plant, "count": $count($sel), "orders": $sel }
  ) : $fail($r)`
  },
  simsSapS4OrderDetail: {
    text: 'One production order from SAP S/4HANA with its item, operations and system status (API_PRODUCTION_ORDER_2_SRV). Input { order }.',
    body: `
  $n := $str($.order);
  $n = "" ? $error("order is required") : (
    $r := $get("${SRV.PO}", "/A_ProductionOrder_2(" & $enc($lit($n)) & ")?$expand=to_ProductionOrderItem,to_ProductionOrderOperation,to_ProductionOrderStatus");
    $okr($r) ? (
      $h := $r.body.d;
      {
        "ok": true, "order": $h.ManufacturingOrder, "etag": $h.__metadata.etag,
        "header": { "orderType": $h.ManufacturingOrderType, "plant": $h.ProductionPlant, "material": $h.Material, "quantity": $num($h.TotalQuantity),
          "confirmed": $num($h.MfgOrderConfirmedYieldQty), "unit": $h.ProductionUnit, "start": $date($h.MfgOrderPlannedStartDate), "finish": $date($h.MfgOrderPlannedEndDate),
          "storageLocation": $h.StorageLocation, "salesOrder": $h.SalesOrder },
        "status": [$h.to_ProductionOrderStatus.results[IsUserStatus = false].StatusShortName],
        "item": $h.to_ProductionOrderItem.results[0].{ "material": Material, "storageLocation": StorageLocation, "planned": $num(MfgOrderItemPlannedTotalQty),
          "received": $num(MfgOrderItemGoodsReceiptQty), "unit": ProductionUnit, "delivered": IsCompletelyDelivered },
        "operations": [$h.to_ProductionOrderOperation.results.{
          "operation": ManufacturingOrderOperation, "workCenter": WorkCenter, "text": MfgOrderOperationText, "quantity": $num(OpPlannedTotalQuantity),
          "yield": $num(OpTotalConfirmedYieldQty), "unit": OperationUnit, "start": $date(OpErlstSchedldExecStrtDte), "finish": $date(OpErlstSchedldExecEndDte),
          "released": OperationIsReleased = "X", "partiallyConfirmed": OperationIsPartiallyConfirmed = "X", "confirmed": OperationIsConfirmed = "X"
        }]
      }
    ) : $merge([$fail($r), { "order": $n }])
  )`
  },
  simsSapS4Stock: {
    text: 'Storage location stock from SAP S/4HANA (API_MATERIAL_STOCK_SRV, A_MatlStkInAcctMod). Input { plant?, material?, storageLocation? }.',
    body: `
  $plant := $.plant ? $string($.plant) : ${PLANT};
  $f := "Plant eq " & $lit($plant) & ($.material ? " and Material eq " & $lit($.material) : "") & ($.storageLocation ? " and StorageLocation eq " & $lit($.storageLocation) : "");
  $r := $get("${SRV.STOCK}", "/A_MatlStkInAcctMod?$filter=" & $enc($f));
  $okr($r) ? (
    $rows := [$r.body.d.results.{ "material": Material, "plant": Plant, "storageLocation": StorageLocation, "batch": Batch, "stockType": InventoryStockType,
      "quantity": $num(MatlWrhsStkQtyInMatlBaseUnit), "unit": MaterialBaseUnit }];
    { "ok": true, "plant": $plant, "count": $count($rows), "stock": $rows }
  ) : $fail($r)`
  },
  simsSapS4Confirm: {
    text: 'Confirms an operation of a production order in SAP S/4HANA (POST ProdnOrdConf2 on API_PROD_ORDER_CONFIRMATION_2_SRV; backflushes the components unless noGoodsMovements). Input { order, operation, yield, scrap?, final?, text?, noGoodsMovements? }. A lost answer comes back as outcome unknown: check SAP before sending it again.',
    body: `
  $b := $merge([
    { "OrderID": $str($.order), "OrderOperation": $str($.operation), "ConfirmationYieldQuantity": $exists($.yield) ? $string($.yield) : "0",
      "ConfirmationScrapQuantity": $exists($.scrap) ? $string($.scrap) : "0", "IsFinalConfirmation": $.final = true },
    $.text ? { "ConfirmationText": $substring($string($.text), 0, 40) } : {},
    $.noGoodsMovements = true ? { "APIConfHasNoGoodsMovements": true } : {}
  ]);
  $r := $post("${SRV.CONF}", "/ProdnOrdConf2", $b, undefined);
  $okr($r) ? (
    $d := $r.body.d;
    { "ok": true, "order": $d.OrderID, "operation": $d.OrderOperation, "confirmation": $d.ConfirmationGroup, "counter": $d.ConfirmationCount,
      "yield": $num($d.ConfirmationYieldQuantity), "scrap": $num($d.ConfirmationScrapQuantity), "final": $d.IsFinalConfirmation, "messages": $warn($r) }
  ) : $merge([$fail($r), { "order": $b.OrderID, "operation": $b.OrderOperation }])`
  },
  simsSapS4GoodsMovement: {
    text: 'Posts a goods movement in SAP S/4HANA (POST A_MaterialDocumentHeader with its items, API_MATERIAL_DOCUMENT_SRV): 101 receipt for an order, 261 issue to an order, 201 to a cost center, 311 transfer, 561 initial entry. Input { movementType, material, quantity, storageLocation, plant?, order?, receivingStorageLocation?, costCenter?, unit? } or { code?, items: [...] }; headerText?, reference?. All items post or none. A lost answer comes back as outcome unknown: check SAP before sending it again.',
    body: `
  $codes := { "101": "02", "102": "02", "261": "03", "262": "03", "201": "03", "202": "03", "551": "03", "552": "03", "311": "04", "312": "04", "501": "05", "502": "05", "561": "05", "562": "05" };
  $in := $exists($.items) ? $.items : [$];
  $item := function($i) { (
    $mt := $str($i.movementType);
    $merge([
      { "Material": $str($i.material), "Plant": $i.plant ? $string($i.plant) : ${PLANT}, "StorageLocation": $str($i.storageLocation),
        "GoodsMovementType": $mt, "QuantityInEntryUnit": $str($i.quantity) },
      $i.unit ? { "EntryUnit": $string($i.unit) } : {},
      $i.order ? { "ManufacturingOrder": $string($i.order) } : {},
      $i.order and $mt in ["101", "102"] ? { "GoodsMovementRefDocType": "F" } : {},
      $i.receivingStorageLocation ? { "IssuingOrReceivingStorageLoc": $string($i.receivingStorageLocation) } : {},
      $i.costCenter ? { "CostCenter": $string($i.costCenter) } : {},
      $i.final = true ? { "IsCompletelyDelivered": true } : {},
      $i.text ? { "MaterialDocumentItemText": $substring($string($i.text), 0, 50) } : {}
    ])
  ) };
  $items := [$in.$item($)];
  $code := $.code ? $string($.code) : ( $c := $lookup($codes, $items[0].GoodsMovementType); $exists($c) ? $c : "03" );
  $b := $merge([
    { "GoodsMovementCode": $code, "MaterialDocumentHeaderText": $.headerText ? $substring($string($.headerText), 0, 25) : "Fuuz goods movement", "to_MaterialDocumentItem": $items },
    $.reference ? { "ReferenceDocument": $substring($string($.reference), 0, 16) } : {}
  ]);
  $r := $post("${SRV.MD}", "/A_MaterialDocumentHeader", $b, undefined);
  $okr($r) ? (
    $d := $r.body.d;
    { "ok": true, "materialDocument": $d.MaterialDocument, "year": $d.MaterialDocumentYear, "code": $d.GoodsMovementCode,
      "items": [$d.to_MaterialDocumentItem.results.{ "item": MaterialDocumentItem, "material": Material, "storageLocation": StorageLocation, "movementType": GoodsMovementType,
        "quantity": $num(QuantityInEntryUnit), "unit": EntryUnit, "debitCredit": DebitCreditCode, "order": ManufacturingOrder }],
      "messages": $warn($r) }
  ) : $fail($r)`
  },
  simsSapS4WarehouseTaskCreate: {
    text: 'Creates a warehouse task in SAP S/4HANA EWM (POST WarehouseTask on API_WAREHOUSE_ORDER_TASK) from a source to a destination bin, optionally picking for an outbound delivery item, and with confirm true confirms it at once (ConfirmWarehouseTaskExact). Input { product, quantity, sourceBin, destinationBin, delivery?, deliveryItem?, processType?, warehouse?, confirm? }. A lost answer comes back as outcome unknown: check SAP before sending it again.',
    body: `
  $wh := $.warehouse ? $string($.warehouse) : ${WH};
  $b := $merge([
    { "Warehouse": $wh, "ProductName": $str($.product), "TargetQuantityInBaseUnit": $str($.quantity), "SourceStorageBin": $str($.sourceBin), "DestinationStorageBin": $str($.destinationBin) },
    $.unit ? { "BaseUnit": $string($.unit) } : {},
    $.processType ? { "WarehouseProcessType": $string($.processType) } : {},
    $.delivery ? { "Delivery": $string($.delivery), "DeliveryItem": $.deliveryItem ? $string($.deliveryItem) : "10" } : {}
  ]);
  $s := $csrf("${SRV.WT}");
  $r := $post("${SRV.WT}", "/WarehouseTask", $b, $s);
  $okr($r) ? (
    $t := $r.body.d;
    $c := $.confirm = true ? $post("${SRV.WT}", "/ConfirmWarehouseTaskExact?Warehouse=" & $enc($lit($wh)) & "&WarehouseTask='" & $t.WarehouseTask & "'&WarehouseTaskItem='" & $t.WarehouseTaskItem & "'", undefined, $s) : undefined;
    $done := $exists($c) and $okr($c);
    $merge([
      { "ok": $exists($c) ? $done : true, "warehouse": $t.Warehouse, "task": $t.WarehouseTask, "item": $t.WarehouseTaskItem, "warehouseOrder": $t.WarehouseOrder,
        "processType": $t.WarehouseProcessType, "product": $t.ProductName, "quantity": $num($t.TargetQuantityInBaseUnit), "unit": $t.BaseUnit,
        "sourceBin": $t.SourceStorageBin, "destinationBin": $t.DestinationStorageBin,
        "status": $done ? $c.body.d.WarehouseTaskStatus : $t.WarehouseTaskStatus, "confirmed": $done },
      $exists($c) and $not($done) ? ( $e := $fail($c); { "confirmError": $e.error, "outcome": $e.outcome } ) : {}
    ])
  ) : $fail($r)`
  },
  simsSapS4WarehouseTaskConfirm: {
    text: 'Confirms a warehouse task in SAP S/4HANA EWM (API_WAREHOUSE_ORDER_TASK): ConfirmWarehouseTaskExact, or ConfirmWarehouseTaskProduct when quantity, destinationBin or exceptionCode is given (less than the target needs exceptionCode DIFF, another bin CHBD). Input { task, item?, warehouse?, quantity?, unit?, destinationBin?, exceptionCode? }. A lost answer comes back as outcome unknown: check SAP before sending it again.',
    body: `
  $wh := $.warehouse ? $string($.warehouse) : ${WH};
  $key := "Warehouse=" & $enc($lit($wh)) & "&WarehouseTask=" & $enc($lit($str($.task))) & "&WarehouseTaskItem=" & $enc($lit($.item ? $.item : "0001"));
  $product := $exists($.quantity) or $exists($.destinationBin) or $exists($.exceptionCode);
  $q := $product ? $join([
    $exists($.quantity) ? "&ActualQuantityInAltvUnit=" & $enc($string($.quantity)) & "M" : "",
    $.unit ? "&AlternativeUnit=" & $enc($lit($.unit)) : "",
    $.destinationBin ? "&DestinationStorageBin=" & $enc($lit($.destinationBin)) : "",
    $.exceptionCode ? "&WarehouseTaskExceptionCode=" & $enc($lit($uppercase($string($.exceptionCode)))) : ""
  ]) : "";
  $r := $post("${SRV.WT}", "/" & ($product ? "ConfirmWarehouseTaskProduct" : "ConfirmWarehouseTaskExact") & "?" & $key & $q, undefined, undefined);
  $okr($r) ? (
    $t := $r.body.d;
    { "ok": true, "task": $t.WarehouseTask, "status": $t.WarehouseTaskStatus, "product": $t.ProductName, "actual": $num($t.ActualQuantityInBaseUnit),
      "difference": $num($t.DifferenceQuantityInBaseUnit), "destinationBin": $t.DestinationStorageBin, "exceptionCode": $t.WarehouseTaskExceptionCode,
      "delivery": $t.Delivery, "messages": $warn($r) }
  ) : $merge([$fail($r), { "task": $str($.task) }])`
  },
  simsSapS4PostGoodsIssue: {
    text: 'Posts the goods issue of an outbound delivery in SAP S/4HANA (PostGoodsIssue on API_OUTBOUND_DELIVERY_SRV; the delivery must be completely picked). Input { delivery }. A lost answer comes back as outcome unknown: check SAP before sending it again.',
    body: `
  $n := $str($.delivery);
  $r := $post("${SRV.DLV}", "/PostGoodsIssue?DeliveryDocument=" & $enc($lit($n)), undefined, undefined);
  $okr($r) ? (
    $d := $r.body.d;
    { "ok": true, "delivery": $d.DeliveryDocument, "goodsMovementStatus": $d.OverallGoodsMovementStatus, "date": $date($d.ActualGoodsMovementDate), "messages": $warn($r) }
  ) : $merge([$fail($r), { "delivery": $n }])`
  }
};

export const transformOf = id => `(${PRELUDE}\n${WORK[id].body}\n)`;
/* the catch path. A change that stopped anywhere but at the logon or the token fetch may have been posted */
const BEFORE_POST = '/^(GET |logon failed)/';
export const failTransform = id => (WORK[id].body.includes('$post(')
  ? `( $why := ${reason('SAP did not answer')}; $merge([{ "ok": false, "error": $why }, $contains($why, ${BEFORE_POST}) ? {} : { "outcome": "unknown" }]) )`
  : `{ "ok": false, "error": ${reason('SAP did not answer')} }`);

function flow(id) {
  const nodes = [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['try'] } },
    { id: 'try', name: 'Try SAP', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['call'], catchNextNodes: ['fail'] } },
    { id: 'call', name: 'Call SAP S/4HANA (OData V2)', type: 'transform', logging: LOG, data: { transform: transformOf(id), nextNodes: ['resp'] } },
    { id: 'fail', name: 'SAP call failed', type: 'transform', logging: LOG, data: { transform: failTransform(id), nextNodes: ['resp'] } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }
  ];
  return { id, header: { name: id, dataFlowTypeId: 'System', moduleId: cfg.module, active: true, logLevelId: 'Info', description: WORK[id].text }, nodes, bindToGateway: false };
}

export function device(passwd) {
  /* a placeholder password stays readable instead of being base64-encoded */
  const auth = /^<.*>$/.test(passwd) ? `Basic <base64 of ${D.user}:${passwd.slice(1, -1)}>` : 'Basic ' + Buffer.from(`${D.user}:${passwd}`).toString('base64');
  return {
    id: DEVICE, name: D.name, deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60,
    description: 'SAP S/4HANA package: OData V2 APIs over HTTP (sims/apps/sap-s4hana/fuuz).',
    configuration: { baseUrl: D.baseUrl, headers: { Authorization: auth, Accept: 'application/json' } }
  };
}

export function build({ passwd = process.env.SAP_S4_PASSWORD || 'Fuuz-Sim-1' } = {}) {
  const devices = [device(passwd)];
  const links = devices.map(d => ({ id: `${GW}.${d.id}`, deviceGatewayId: GW, deviceId: d.id }));
  const flows = [...Object.keys(WORK).map(flow), ...SAMPLES.map(s => sampleFlow(s.id, cfg.module)), suiteFlow(cfg.module)];
  const moduleGroups = [{ ...cfg.moduleGroup }];
  const modules = [{ id: cfg.module, name: cfg.moduleName, description: 'SAP S/4HANA simulator: OData V2 flows (sims/apps/sap-s4hana/fuuz).', moduleGroupId: cfg.moduleGroup.id }];
  return { gateway: GW, moduleGroups, modules, devices, links, subscriptions: [], flows };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pkg = build({ passwd: '<set SAP_S4_PASSWORD at install>' });
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'fuuz-sap-s4hana.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log(`dist/fuuz-sap-s4hana.json: devices ${pkg.devices.map(d => `${d.id} [${d.deviceDriverId}]`).join(', ')}; ${pkg.flows.length} System flows`);
}
