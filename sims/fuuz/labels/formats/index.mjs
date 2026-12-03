/*
 * formats/index.mjs: the label formats the app seeds, one per factory, each mapped to that simulator's real
 * production signal. All ZPL here is written for this app (formats/*.zpl).
 *
 *   FORMATS[i] = { id, name, description, notes, site, productFamily, widthIn, heightIn, dpi, template, bindings, trigger,
 *                  printerDeviceId, copies, sample: { message, read?, expect } }
 *
 * bindings: placeholder -> JSONata over the event (see lib/core.js normalizeSignal + matchTrigger):
 *   { device, subscription, routingKey, topic, value, payload, words, fields, key, count, receivedAt }
 * format (optional): upper | digits:N | max:N | gs1 | fixed:N | int (lib/core.js formatValue).
 * sample.message is the raw message the gateway delivers for that subscription (the shapes fuuz/native/decode.js reads),
 * built from the simulator presets' own values; sample.read is a device function answer (cheese: plcReadTags).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const zpl = f => fs.readFileSync(path.join(HERE, f), 'utf8').replace(/\r\n/g, '\n');
import { GATEWAY } from '../../gateway.mjs';
export { GATEWAY };
export const TENANT = 'tenant';
/* the routing key a gateway message carries (fuuz/native/logix.mjs bindingKey; the last segment is the subscription key) */
export const routingKey = (driverType, driver, device, subType, key) => `mfgx.tenant.${TENANT}.deviceSubscription.${driverType}.${driver}.${device}.${GATEWAY}.${subType}.sims.${device}.${key}`;

/* Modbus words as the Productivity PLC sim serves them: 32-bit low word first, strings 2 characters per register, first in the high byte */
export function modbusWords(layout, length) {
  const w = new Array(length).fill(0);
  for (const f of layout) {
    if (f.type === 'u16') { w[f.at] = f.value & 0xFFFF; }
    if (f.type === 'u32') { w[f.at] = f.value & 0xFFFF; w[f.at + 1] = Math.floor(f.value / 65536) & 0xFFFF; }
    if (f.type === 'string') { const s = String(f.value).padEnd(f.length, '\0'); for (let k = 0; k < f.length / 2; k++) { w[f.at + k] = (s.charCodeAt(2 * k) << 8) | s.charCodeAt(2 * k + 1); } }
  }
  return w;
}

const DATE = '"[Y0001]-[M01]-[D01]"';
const DATETIME = '"[Y0001]-[M01]-[D01] [H01]:[m01]"';
/* GS1 company prefix used by every GS1 key here: 0614141 is the example prefix of the GS1 General Specifications (not a real company's) */
const GS1_PREFIX = '0614141';

/* ---- 1. ACME Distilling, Bardstown (modbus-distillery): posting BT_CaseLabel, IR 550-570, handshake coil 16 ---- */
const DIST_DECODE = [
  { name: 'seq', at: 0, type: 'u32' }, { name: 'bottles', at: 2, type: 'u32' }, { name: 'cases', at: 4, type: 'u16' },
  { name: 'count', at: 5, type: 'u32' }, { name: 'sku', at: 7, type: 'string', length: 16 }, { name: 'lot', at: 15, type: 'string', length: 12 }
];
const distWords = modbusWords([
  { at: 0, type: 'u32', value: 7 }, { at: 2, type: 'u32', value: 120 }, { at: 4, type: 'u16', value: 10 }, { at: 5, type: 'u32', value: 840 },
  { at: 7, type: 'string', length: 16, value: 'ACME BIB 750ML' }, { at: 15, type: 'string', length: 12, value: 'L26336-BIB' }
], 21);

/* ---- 5. VIN decode tables (apps/mqtt-auto-plant/src/vin.mjs) ---- */
const VIN_MODELS = '{"R5S": "ACME RX5", "R7S": "ACME RX7", "C6C": "ACME RC6 COUPE", "R5E": "ACME RX5e (BEV)"}';
const VIN_TRIMS = '{"1": "BASE", "2": "SPORT", "3": "PREMIUM", "4": "PERFORMANCE"}';

export const FORMATS = [
  {
    id: 'zplLabel_BourbonPalletBardstown',
    name: 'Bourbon pallet label - Bardstown',
    description: 'ACME Distilling, Bardstown KY: bottling-line pallet label (4 x 6 in, 203 dpi) printed when the Productivity PLC posts production (posting BT_CaseLabel, every 120 good bottles).',
    notes: '1.0.0: seeded by the Plant Sim Labels app.',
    site: 'ACME Distilling - Bardstown, KY', productFamily: 'Bourbon whiskey (750 ml, cases of 12)',
    widthIn: 4, heightIn: 6, dpi: 203, template: zpl('bourbonPallet.zpl'),
    bindings: [
      { name: 'plant', path: '"BARDSTOWN, KENTUCKY"', sample: 'BARDSTOWN, KENTUCKY', description: 'Constant: the distillery' },
      { name: 'productName', path: '( $n := $lookup({"ACME BIB 750ML": "KENTUCKY STRAIGHT BOURBON WHISKEY, BOTTLED IN BOND"}, fields.sku); $exists($n) ? $n : fields.sku )', sample: 'KENTUCKY STRAIGHT BOURBON WHISKEY, BOTTLED IN BOND', description: 'Product name looked up from the SKU' },
      { name: 'sku', path: 'fields.sku', sample: 'ACME BIB 750ML', description: 'BT_Post_SKU (IR 557, 16 characters)' },
      { name: 'bottles', path: 'fields.bottles', sample: '120', description: 'BT_Post_Bottles (IR 552, uint32)' },
      { name: 'cases', path: 'fields.cases', sample: '10', description: 'BT_Post_Cases (IR 554)' },
      { name: 'palletNo', path: 'fields.seq', format: 'digits:5', sample: '00007', description: 'BT_Post_Seq (IR 550, uint32), the posting number' },
      { name: 'postingNo', path: 'fields.seq', sample: '7', description: 'BT_Post_Seq again, unpadded' },
      { name: 'lot', path: 'fields.lot', sample: 'L26336-BIB', description: 'BT_Post_Lot (IR 565, 12 characters)' },
      { name: 'bottledAt', path: `$fromMillis($toMillis(receivedAt), ${DATETIME})`, sample: '2026-12-03 14:05', description: 'When the posting arrived (UTC)' },
      { name: 'proof', path: '"100 PROOF (50% ALC/VOL)"', sample: '100 PROOF (50% ALC/VOL)', description: 'Constant: bottled-in-bond proof' }
    ],
    trigger: { device: 'simsDistilleryModbus', subscription: 'POST', mode: 'change', keyPath: 'fields.seq', decode: DIST_DECODE,
      ack: { functionId: 'modbusWriteCoils', request: { address: 16, values: [true] }, description: 'BT_Post_Ack: coil 16 = 1 after printing' } },
    printerDeviceId: null, copies: 1,
    sample: {
      message: { topic: routingKey('modbus', 'modbusTCP', 'simsDistilleryModbus', 'modbusValues', 'POST'), value: JSON.stringify(distWords) },
      expect: { sku: 'ACME BIB 750ML', lot: 'L26336-BIB', bottles: '120', cases: '10', palletNo: '00007' }
    }
  },
  {
    id: 'zplLabel_CheddarPalletSscc',
    name: 'Cheddar pallet SSCC label - Green Bay',
    description: 'ACME Creamery, Green Bay: GS1 logistics label (4 x 6 in, 203 dpi) with SSCC, GTIN, count, net weight and lot in GS1-128, printed when the ControlLogix posts a pallet (PkgPost, every 40 blocks).',
    notes: '1.0.0: seeded by the Plant Sim Labels app.',
    site: 'ACME Creamery - Green Bay, WI', productFamily: 'Cheddar 40 lb blocks',
    widthIn: 4, heightIn: 6, dpi: 203, template: zpl('cheddarPalletSscc.zpl'),
    bindings: [
      { name: 'site', path: '"GREEN BAY, WISCONSIN"', sample: 'GREEN BAY, WISCONSIN', description: 'Constant: the plant' },
      { name: 'palletNo', path: 'fields.seq', sample: '12', description: 'PkgPost.Seq, the posting number' },
      { name: 'sscc', path: `"0${GS1_PREFIX}" & $formatInteger(fields.seq, "000000000")`, format: 'gs1', sample: '00614141000000012', description: 'SSCC: extension 0, company prefix, 9-digit serial (the posting number), GS1 check digit' },
      { name: 'ssccText', path: `"(00) 0${GS1_PREFIX}" & $formatInteger(fields.seq, "000000000")`, format: 'gs1', sample: '(00) 00614141000000012', description: 'SSCC as people read it' },
      { name: 'gtin', path: `"1${GS1_PREFIX}00040"`, format: 'gs1', sample: '1061414100040', description: 'GTIN-14 of the 40 lb block case (constant per product)' },
      { name: 'product', path: 'fields.product', sample: 'CHEDDAR 40LB BLOCK', description: 'PkgPost.Product' },
      { name: 'blocks', path: 'fields.blocks', sample: '40', description: 'PkgPost.Blocks' },
      { name: 'blocks4', path: 'fields.blocks', format: 'digits:4', sample: '0040', description: 'PkgPost.Blocks for AI (37), 4 digits so the Code 128 C pairs come out even' },
      { name: 'netWeight', path: '$formatInteger($round(fields.netWeight * 100), "000000")', sample: '073200', description: 'AI (3102): kg with 2 decimals, 6 digits' },
      { name: 'netWeightText', path: '$formatNumber(fields.netWeight, "#,##0.0") & " KG"', sample: '732.0 KG', description: 'PkgPost.NetWeight' },
      { name: 'lot', path: 'fields.lot', format: 'upper', sample: 'CH261203-04', description: 'PkgPost.Lot, the cheddaring lot' },
      { name: 'packedAt', path: `$fromMillis($toMillis(receivedAt), ${DATETIME})`, sample: '2026-12-03 14:05', description: 'When the posting arrived (UTC)' }
    ],
    trigger: { device: 'simsCheeseLogix', subscription: 'pkgpost_seq', mode: 'change', keyPath: 'value',
      read: { functionId: 'plcReadTags', request: [
        { tag: 'PkgPost.Seq', type: 'DINT' }, { tag: 'PkgPost.Blocks', type: 'DINT' }, { tag: 'PkgPost.NetWeight', type: 'REAL' },
        { tag: 'PkgPost.Lot', type: 'STRING' }, { tag: 'PkgPost.Product', type: 'STRING' }, { tag: 'PkgPost.GoodCount', type: 'DINT' }],
      fields: { seq: 'PkgPost.Seq', blocks: 'PkgPost.Blocks', netWeight: 'PkgPost.NetWeight', lot: 'PkgPost.Lot', product: 'PkgPost.Product', goodCount: 'PkgPost.GoodCount' },
      description: 'The other PkgPost members, read when the posting number changes' },
      ack: { functionId: 'plcWriteTag', request: { tag: 'PkgPost.Ack', type: 'BOOL', value: true }, description: 'PkgPost.Ack = 1 after printing' } },
    printerDeviceId: null, copies: 1,
    sample: {
      message: { topic: routingKey('plc', 'ethernetIpPlc', 'simsCheeseLogix', 'tagValues', 'pkgpost_seq'), value: '12' },
      read: [{ tag: 'PkgPost.Seq', value: 12 }, { tag: 'PkgPost.Blocks', value: 40 }, { tag: 'PkgPost.NetWeight', value: 732 }, { tag: 'PkgPost.Lot', value: 'CH261203-04' },
        { tag: 'PkgPost.Product', value: 'CHEDDAR 40LB BLOCK' }, { tag: 'PkgPost.GoodCount', value: 480 }],
      expect: { sscc: '006141410000000128', gtin: '10614141000408', netWeight: '073200', blocks4: '0040', lot: 'CH261203-04' }
    }
  },
  {
    id: 'zplLabel_MilkCaseDetroit',
    name: 'Milk case label - Detroit',
    description: 'ACME Detroit Dairy: case label (4 x 3 in, 203 dpi) with lot, best-by date and a GS1-128 (01)(17)(10) barcode, printed every 12 bottles off filler FILL1 (OPC UA ProdProcessedCount).',
    notes: '1.0.0: seeded by the Plant Sim Labels app.',
    site: 'ACME Detroit Dairy - Detroit, MI', productFamily: 'Fluid milk (half gallon, cases of 12)',
    widthIn: 4, heightIn: 3, dpi: 203, template: zpl('milkCase.zpl'),
    bindings: [
      { name: 'product', path: '"2% REDUCED FAT MILK"', sample: '2% REDUCED FAT MILK', description: 'Constant (the filler has no product node subscribed)' },
      { name: 'pack', path: '"12 x 1/2 GAL (1.89 L)"', sample: '12 x 1/2 GAL (1.89 L)', description: 'Constant: pack' },
      { name: 'bestBy', path: '$fromMillis($toMillis(receivedAt) + 21 * 86400000, "[MNn,3-3] [D01] [Y0001]")', format: 'upper', sample: 'DEC 24 2026', description: 'Filled + 21 days' },
      { name: 'bestByYmd', path: '$fromMillis($toMillis(receivedAt) + 21 * 86400000, "[Y01][M01][D01]")', sample: '261224', description: 'AI (17) YYMMDD' },
      { name: 'lot', path: '"D" & $fromMillis($toMillis(receivedAt), "[Y01][d001]") & "F1"', sample: 'D26337F1', description: 'D + year + day of year + filler line' },
      { name: 'caseNo', path: '$floor(count / 12)', sample: '121', description: 'Bottle count / 12' },
      { name: 'line', path: '"FILL1"', sample: 'FILL1', description: 'Constant: the packaging line' },
      { name: 'gtin', path: `"1${GS1_PREFIX}00512"`, format: 'gs1', sample: '1061414100512', description: 'GTIN-14 of the case (constant per product)' },
      { name: 'filledAt', path: `$fromMillis($toMillis(receivedAt), ${DATETIME})`, sample: '2026-12-03 14:05', description: 'When the count arrived (UTC)' },
      { name: 'bottleCount', path: 'count', sample: '1452', description: 'Filler_ProdProcessedCount' }
    ],
    trigger: { device: 'simsFoodPlantOpcua', subscription: 'Filler_ProdProcessedCount', mode: 'everyN', countPath: 'value', everyN: 12 },
    printerDeviceId: null, copies: 1,
    sample: {
      message: { topic: routingKey('opcua', 'opcuaClient', 'simsFoodPlantOpcua', 'nodeValues', 'Filler_ProdProcessedCount'), value: '1452' },
      expect: { caseNo: '121', bottleCount: '1452', line: 'FILL1' }
    }
  },
  {
    id: 'zplLabel_VinTagSpartanburg',
    name: 'Vehicle VIN tag - Spartanburg',
    description: 'ACME Motors, Spartanburg: VIN tag (4 x 2 in, 300 dpi) with the VIN in Code 128 and the model, trim, model year and serial decoded from it, printed when a vehicle comes off the GA line (UNS GA-LINE LastOff/VIN).',
    notes: '1.0.0: seeded by the Plant Sim Labels app.',
    site: 'ACME Motors - Spartanburg, SC', productFamily: 'Vehicles (RX5, RX7, RC6, RX5e)',
    widthIn: 4, heightIn: 2, dpi: 300, template: zpl('vinTag.zpl'),
    bindings: [
      { name: 'plant', path: '"SPARTANBURG SC"', sample: 'SPARTANBURG SC', description: 'Constant: the plant' },
      { name: 'vin', path: 'value', format: 'upper', sample: '5ACR5S2A8VS104233', description: 'The UNS value of LastOff/VIN' },
      { name: 'model', path: `$lookup(${VIN_MODELS}, $substring(value, 3, 3))`, sample: 'ACME RX5', description: 'VIN positions 4-6' },
      { name: 'trim', path: `$lookup(${VIN_TRIMS}, $substring(value, 6, 1))`, sample: 'SPORT', description: 'VIN position 7' },
      { name: 'modelYear', path: '$string(2010 + $length($substringBefore("ABCDEFGHJKLMNPRSTVWXY123456789", $substring(value, 9, 1))))', sample: '2027', description: 'VIN position 10' },
      { name: 'serial', path: '$substring(value, 11)', sample: '104233', description: 'VIN positions 12-17' },
      { name: 'builtAt', path: `$fromMillis($exists(payload.timestamp) ? payload.timestamp : $toMillis(receivedAt), ${DATETIME})`, sample: '2026-12-03 14:05', description: 'The UNS message timestamp' }
    ],
    trigger: { device: 'simsAutoPlantMqtt', subscription: 'lastoff_vin', topicFilter: 'acme/spartanburg/assembly/ga-line/LastOff/VIN', mode: 'change', keyPath: 'value' },
    printerDeviceId: null, copies: 1,
    sample: {
      message: { topic: routingKey('mqtt', 'mqttClient', 'simsAutoPlantMqtt', 'mqttTopics', 'lastoff_vin'),
        value: { topic: 'acme/spartanburg/assembly/ga-line/LastOff/VIN', message: JSON.stringify({ value: '5ACR5S2A8VS104233', timestamp: 1796306700000, quality: 'GOOD' }) } },
      expect: { vin: '5ACR5S2A8VS104233', model: 'ACME RX5', trim: 'SPORT', modelYear: '2027', serial: '104233' }
    }
  },
  {
    id: 'zplLabel_Asm01CaseLabel',
    name: 'Assembly case label - Detroit line 1',
    description: 'ACME Detroit assembly line 1: part case label (4 x 3 in, 203 dpi) with part number, work order, quantity and a container serial, printed on every PostProduction message of an assembly cell (MQTT, every 50 parts).',
    notes: '1.0.0: seeded by the Plant Sim Labels app.',
    site: 'ACME Detroit Assembly - Detroit, MI', productFamily: 'Brake assemblies',
    widthIn: 4, heightIn: 3, dpi: 203, template: zpl('asmCase.zpl'),
    bindings: [
      { name: 'partNumber', path: 'payload.context.PartNumber', sample: 'BRK-4410-A', description: 'context.PartNumber (ASMn_Job_PartNumber)' },
      { name: 'quantity', path: 'payload.context.Quantity', sample: '50', description: 'context.Quantity (parts in this posting)' },
      { name: 'cases', path: 'payload.context.Cases', sample: '5', description: 'context.Cases' },
      { name: 'workOrder', path: 'payload.context.WorkOrder', sample: 'WO-260412', description: 'context.WorkOrder' },
      { name: 'station', path: 'payload.context.Station', sample: 'ASM-01', description: 'context.Station' },
      { name: 'containerSerial', path: '$join([$replace(payload.context.Station, "-", ""), $formatInteger(payload.seq, "000000")], "-")', sample: 'ASM01-000012', description: 'Station + posting number' },
      { name: 'posting', path: 'payload.posting & " #" & $string(payload.seq)', sample: 'ASM01_Label #12', description: 'Posting id and number' },
      { name: 'packedAt', path: `$fromMillis($toMillis(payload.timestamp), ${DATETIME})`, sample: '2026-12-03 14:05', description: 'Posting timestamp (UTC)' }
    ],
    trigger: { device: 'simsMqttFactory', subscription: 'postproduction', topicFilter: 'acme/detroit/assembly/line1/+/PostProduction', mode: 'change', keyPath: 'payload.posting,payload.seq' },
    printerDeviceId: null, copies: 1,
    sample: {
      message: { topic: routingKey('mqtt', 'mqttClient', 'simsMqttFactory', 'mqttTopics', 'postproduction'),
        value: { topic: 'acme/detroit/assembly/line1/asm-01/PostProduction', message: JSON.stringify({
          type: 'PostProduction', posting: 'ASM01_Label', name: 'ASM-01 case label', device: 'MQTT-FACTORY', seq: 12, timestamp: '2026-12-03T14:05:00.000Z',
          counter: 'ASM01_ProdProcessedCount', count: 600, qty: 50, source: 'count',
          context: { Quantity: 50, Cases: 5, PartNumber: 'BRK-4410-A', WorkOrder: 'WO-260412', Station: 'ASM-01', TotalCount: 600 } }) } },
      expect: { partNumber: 'BRK-4410-A', quantity: '50', workOrder: 'WO-260412', containerSerial: 'ASM01-000012' }
    }
  }
];

/* the save/seed input of a format (what lib/core.js normalizeDesign takes) */
export const designInput = f => ({ name: f.name, description: f.description, notes: f.notes, site: f.site, productFamily: f.productFamily, widthIn: f.widthIn, heightIn: f.heightIn,
  dpi: f.dpi, template: f.template, bindings: f.bindings, trigger: f.trigger, printerDeviceId: f.printerDeviceId, copies: f.copies,
  samplePayload: { message: f.sample.message, ...(f.sample.read ? { read: f.sample.read } : {}) } });

/* the subscriptions the triggers listen to: existing ones (from the simulator packages) and the ones the learner adds */
export const SOURCES = [
  { device: 'simsDistilleryModbus', driverType: 'modbus', driver: 'modbusTCP', subType: 'modbusValues', key: 'POST', exists: false,
    name: 'Input Register 550+21', configuration: { address: 550, length: 21, registerType: 'Input Register', swapEndianness: false, storeAndForward: false, continuousValues: true },
    description: 'Distillery production posting block (BT_Post_*: seq, bottles, cases, count, SKU, lot)' },
  { device: 'simsCheeseLogix', driverType: 'plc', driver: 'ethernetIpPlc', subType: 'tagValues', key: 'pkgpost_seq', exists: false,
    name: 'PkgPost.Seq', configuration: { tag: 'PkgPost.Seq', type: 'DINT', storeAndForward: false, continuousValues: true },
    description: 'Cheese plant pallet posting number (PkgPost.Seq, DINT)' },
  { device: 'simsFoodPlantOpcua', driverType: 'opcua', driver: 'opcuaClient', subType: 'nodeValues', key: 'Filler_ProdProcessedCount', exists: true,
    name: 'AREA-PACKAGING/LINE-FILL1/FILLER01/Mirror/ProdProcessedCount', configuration: { nodes: ['ns=1;s=ENT-ACME/SITE-DETROIT/AREA-PACKAGING/LINE-FILL1/FILLER01/Mirror/ProdProcessedCount'], storeAndForward: false, continuousValues: true },
    description: 'Food plant filler bottle counter (in the Food Plant package)' },
  { device: 'simsAutoPlantMqtt', driverType: 'mqtt', driver: 'mqttClient', subType: 'mqttTopics', key: 'lastoff_vin', exists: false,
    name: 'acme/spartanburg/assembly/ga-line/LastOff/VIN', configuration: { topics: ['acme/spartanburg/assembly/ga-line/LastOff/VIN'], storeAndForward: false, continuousValues: false, payloadEncoding: 'json' },
    description: 'Auto plant: VIN of the last vehicle off the GA line (UNS, retained, on change)' },
  { device: 'simsMqttFactory', driverType: 'mqtt', driver: 'mqttClient', subType: 'mqttTopics', key: 'postproduction', exists: false,
    name: 'acme/detroit/assembly/line1/+/PostProduction', configuration: { topics: ['acme/detroit/assembly/line1/+/PostProduction'], storeAndForward: false, continuousValues: false, payloadEncoding: 'json' },
    description: 'MQTT factory: PostProduction messages of the assembly cells (QoS 1, not retained)' }
];
export const subscriptionId = s => `sims.${s.device}.${s.key}`;
