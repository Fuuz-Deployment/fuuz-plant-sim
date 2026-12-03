/*
 * formats/mappings.mjs: how each sample label's placeholders get their values, as native Fuuz Data Mappings
 * (lib/mapping.mjs builds them; mappings/<flowId>.json holds what the Data Mapper saved).
 *
 * One Data Mapping and one System flow per design (a Data Mapping node names its mapping when the flow is built, so
 * one shared flow cannot pick a design's mapping at run time). labelsPrint runs the design's flow with $executeFlow.
 * Event fields as labelsPrint "Shape the event" gives them: { device, subscription, topic, value, payload, words,
 * fields, key, count, receivedAt }. prepare adds { prep } for the string work the Data Mapper cannot do.
 */
const UTC_MINUTE = 'YYYY-MM-DD HH:mm';
/* GS1 keys use the company prefix 0614141, the example prefix of the GS1 General Specifications (not a real company's) */
/* VIN position 10 -> model year (the auto plant simulator's table, apps/mqtt-auto-plant/src/vin.mjs) */
const YEAR_CODES = 'ABCDEFGHJKLMNPRSTVWXY123456789';
const MODEL_YEARS = Object.fromEntries([...YEAR_CODES].map((c, i) => [c, String(2010 + i)]));

export const MAPPINGS = [
  {
    designId: 'zplLabel_BourbonPalletBardstown', dataMappingId: 'labelMap_BourbonPallet', flowId: 'labelMapBourbonPallet',
    name: 'Label: Bourbon pallet (Bardstown)',
    tables: { 'Product names': { 'ACME BIB 750ML': 'KENTUCKY STRAIGHT BOURBON WHISKEY, BOTTLED IN BOND' } },
    outputs: {
      plant: { constant: 'BARDSTOWN, KENTUCKY' },
      productName: { lookup: 'Product names', from: 'fields.sku' },
      sku: { from: 'fields.sku' }, bottles: { from: 'fields.bottles' }, cases: { from: 'fields.cases' },
      palletNo: { from: 'fields.seq' }, postingNo: { from: 'fields.seq' }, lot: { from: 'fields.lot' },
      bottledAt: { date: { from: 'receivedAt', format: UTC_MINUTE } },
      proof: { constant: '100 PROOF (50% ALC/VOL)' }
    }
  },
  {
    designId: 'zplLabel_CheddarPalletSscc', dataMappingId: 'labelMap_CheddarPalletSscc', flowId: 'labelMapCheddarPalletSscc',
    name: 'Label: Cheddar pallet SSCC (Green Bay)',
    prepare: `(
  $body := "0" & "0614141" & $formatInteger(fields.seq, "000000000");
  $merge([$, { "prep": { "ssccBody": $body, "ssccText": "(00) " & $body, "netWeightText": $formatNumber(fields.netWeight, "#,##0.0") & " KG" } }])
)`,
    outputs: {
      site: { constant: 'GREEN BAY, WISCONSIN' },
      palletNo: { from: 'fields.seq' },
      sscc: { from: 'prep.ssccBody' }, ssccText: { from: 'prep.ssccText' },
      gtin: { constant: '1061414100040' },
      product: { from: 'fields.product' }, blocks: { from: 'fields.blocks' }, blocks4: { from: 'fields.blocks' },
      netWeight: { formula: 'round(kg * 100)', vars: { kg: 'fields.netWeight' } },
      netWeightText: { from: 'prep.netWeightText' },
      lot: { from: 'fields.lot' },
      packedAt: { date: { from: 'receivedAt', format: UTC_MINUTE } }
    }
  },
  {
    designId: 'zplLabel_MilkCaseDetroit', dataMappingId: 'labelMap_MilkCase', flowId: 'labelMapMilkCase',
    name: 'Label: Milk case (Detroit)',
    outputs: {
      product: { constant: '2% REDUCED FAT MILK' }, pack: { constant: '12 x 1/2 GAL (1.89 L)' },
      bestBy: { date: { from: 'receivedAt', addDays: 21, format: 'MMM DD YYYY' } },
      bestByYmd: { date: { from: 'receivedAt', addDays: 21, format: 'YYMMDD' } },
      lot: { date: { from: 'receivedAt', format: '[D]YYDDDD[F1]' } },
      caseNo: { formula: 'floor(count / 12)', vars: { count: 'count' } },
      line: { constant: 'FILL1' }, gtin: { constant: '1061414100512' },
      filledAt: { date: { from: 'receivedAt', format: UTC_MINUTE } },
      bottleCount: { from: 'count' }
    }
  },
  {
    designId: 'zplLabel_VinTagSpartanburg', dataMappingId: 'labelMap_VinTag', flowId: 'labelMapVinTag',
    name: 'Label: VIN tag (Spartanburg)',
    prepare: `$merge([$, { "prep": {
  "modelCode": $substring(value, 3, 3), "trimCode": $substring(value, 6, 1), "yearCode": $substring(value, 9, 1), "serial": $substring(value, 11),
  "builtAt": $fromMillis($exists(payload.timestamp) ? payload.timestamp : $toMillis(receivedAt))
} }])`,
    tables: {
      'VIN models': { R5S: 'ACME RX5', R7S: 'ACME RX7', C6C: 'ACME RC6 COUPE', R5E: 'ACME RX5e (BEV)' },
      'VIN trims': { 1: 'BASE', 2: 'SPORT', 3: 'PREMIUM', 4: 'PERFORMANCE' },
      'Model years': MODEL_YEARS
    },
    outputs: {
      plant: { constant: 'SPARTANBURG SC' },
      vin: { from: 'value' },
      model: { lookup: 'VIN models', from: 'prep.modelCode' },
      trim: { lookup: 'VIN trims', from: 'prep.trimCode' },
      modelYear: { lookup: 'Model years', from: 'prep.yearCode' },
      serial: { from: 'prep.serial' },
      builtAt: { date: { from: 'prep.builtAt', format: UTC_MINUTE } }
    }
  },
  {
    designId: 'zplLabel_Asm01CaseLabel', dataMappingId: 'labelMap_AsmCase', flowId: 'labelMapAsmCase',
    name: 'Label: Assembly case (Detroit line 1)',
    prepare: `$merge([$, { "prep": {
  "containerSerial": $replace(payload.context.Station, "-", "") & "-" & $formatInteger(payload.seq, "000000"),
  "posting": payload.posting & " #" & $string(payload.seq)
} }])`,
    outputs: {
      partNumber: { from: 'payload.context.PartNumber' }, quantity: { from: 'payload.context.Quantity' }, cases: { from: 'payload.context.Cases' },
      workOrder: { from: 'payload.context.WorkOrder' }, station: { from: 'payload.context.Station' },
      containerSerial: { from: 'prep.containerSerial' }, posting: { from: 'prep.posting' },
      packedAt: { date: { from: 'payload.timestamp', format: UTC_MINUTE } }
    }
  }
];
export const mappingOf = designId => MAPPINGS.find(m => m.designId === designId);
