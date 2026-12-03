#!/usr/bin/env node
/*
 * build.mjs: the Fuuz records of the Plant Sim Labels app, from config.json, formats/ and src/.
 *
 *   node build.mjs            writes dist/fuuz-labels.json (deterministic: same sources, same bytes)
 *
 *   moduleGroups / modules    plantSimulators / simsLabels
 *   flows                     labelsPrint, labelsOnSignal, labelsSeed, labelsDesignApi (src/flows.mjs) and one inactive
 *                             Integration flow per simulator source, labelsSignal<Simulator>
 *   screens                   Plant Sim Label Designs: a canvas screen showing one HTML page (src/page/*, with
 *                             lib/core.js and lib/render.mjs inlined) through the screen bridge of ../lib/canvas-page.mjs
 *                             (build.mfgx runs no React sandbox screens), and its route
 *   customFields              the DocumentDesign custom field definitions (createDataModelCustomField), provisioned once
 *                             per tenant by setup.graphql (node package.mjs --emit <dir>)
 *   seeds                     the sample label formats labelsSeed creates (for reference; the flow carries them)
 *   subscriptions             the device subscriptions the signal flows listen to (the learner creates them; README)
 *   printer                   the printer device the learner creates (not shipped)
 */
import fs from 'node:fs';
import { readConfig } from '../gateway.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allFlows, SEEDS, signalFlowId, CORE_SRC } from './src/flows.mjs';
import { SOURCES, subscriptionId, GATEWAY } from './formats/index.mjs';
import { canvasPageDesign, pageHtml } from '../lib/canvas-page.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const cfg = readConfig(path.join(HERE, 'config.json'));
const read = p => fs.readFileSync(path.join(HERE, p), 'utf8').replace(/\r\n/g, '\n');

/* DocumentDesign custom fields: the document metadata the MES Label Designer also writes (same api names), plus the
 * label-specific ones. Values come from lib/core.js customFields(design) on every save. */
const cf = (apiFieldName, label, type, description, groupLabel) => ({ apiFieldName, label, dataModelCustomFieldTypeId: type, description,
  dataModelName: 'DocumentDesign', showOnTables: true, showOnForms: true, groupLabel, deprecationReason: '' });
export const CUSTOM_FIELDS = [
  cf('documentType', 'Document Type', 'text', 'Output type as a DocumentRenderFormat id (Zpl for labels).', 'Document'),
  cf('documentEngine', 'Engine', 'text', 'What renders the design: zpl-handlebars for ZPL labels.', 'Document'),
  cf('pageWidth', 'Page Width', 'decimal', 'Label width in pageSizeUnit.', 'Document'),
  cf('pageHeight', 'Page Height', 'decimal', 'Label height in pageSizeUnit.', 'Document'),
  cf('pageSizeUnit', 'Page Size Unit', 'text', 'Unit of pageWidth and pageHeight (in).', 'Document'),
  cf('printDpi', 'Print DPI', 'decimal', 'Print density in dots per inch: 152, 203, 300 or 600.', 'Document'),
  cf('pageOrientation', 'Orientation', 'text', 'portrait or landscape.', 'Document'),
  cf('labelSite', 'Site', 'text', 'Factory the label is printed at.', 'Label'),
  cf('labelProductFamily', 'Product Family', 'text', 'Products the label is for.', 'Label'),
  cf('labelSourceDevice', 'Source Device', 'text', 'Device whose production signal prints the label (empty: manual printing only).', 'Label'),
  cf('labelSourceKey', 'Source Subscription / Topic', 'text', 'Subscription key or MQTT topic filter the label listens to.', 'Label'),
  cf('labelTrigger', 'Print When', 'text', 'change (one label per posting), everyN or always.', 'Label'),
  cf('labelPrinterDeviceId', 'Printer Device', 'text', 'Printer device the label prints on (empty: recorded, not printed).', 'Label')
];

/* the screen's page: src/page/page.js with lib/core.js (LABEL_CORE, the same code the flows run) and lib/render.mjs
   (ZPL, the offline preview) inlined ahead of it, behind the screen bridge of ../lib/canvas-page.mjs */
export function screenPage() {
  const js = read('src/page/page.js');
  if (/\bquery\s+[A-Z]\w*\s*[({]|mutation\s+[A-Z]/.test(js)) { throw new Error('src/page/page.js: GraphQL in the page (go through labelsDesignApi)'); }
  const render = read('lib/render.mjs').replace(/^export /gm, '');
  const lib = CORE_SRC + '\nvar ZPL = (function () {\n' + render + '\nreturn { renderZpl: renderZpl };\n})();\n';
  return pageHtml({ title: 'Label Designs', css: read('src/page/page.css'), js: lib + js, config: {}, configVar: '__LABELS__', prefix: 'lbl' });
}
export const screenDesign = () => canvasPageDesign({ prefix: 'lbl', title: 'Label Designs', html: screenPage(), apiFlow: cfg.flows.api });

export function build() {
  const S = cfg.screen;
  const flows = allFlows();
  const screen = {
    id: S.id, name: S.name, description: S.description, active: true, moduleId: cfg.module, edgeScreen: false, forceFullscreen: false, isWidget: false,
    version: { description: `${cfg.package.version}: ${S.description}`, design: screenDesign() },
    flowIds: [cfg.flows.api]
  };
  const route = { id: S.route.id, title: S.route.title, path: S.route.path, moduleId: cfg.module, screenId: S.id, isMenuAccessible: true, submenu: '', isFullscreen: false };
  return {
    $comment: 'Generated by sims/fuuz/labels/build.mjs. Do not edit; change config.json, formats/ or src/ and rebuild.',
    package: { id: cfg.package.id, version: cfg.package.version },
    gateway: GATEWAY,
    moduleGroups: [{ id: cfg.moduleGroup.id, name: cfg.moduleGroup.name, icon: cfg.moduleGroup.icon, description: cfg.moduleGroup.description }],
    modules: [{ id: cfg.module, name: cfg.moduleName, description: 'Label designs (DocumentDesign, ZPL), the Label Designs screen and the flows that print a label on a production signal.', moduleGroupId: cfg.moduleGroup.id }],
    flows,
    screens: [screen],
    routes: [route],
    customFields: CUSTOM_FIELDS,
    renderFormats: [{ id: 'Zpl', label: 'ZPL', description: 'Zebra Programming Language label (raw printer commands)', mimeType: 'text/plain', extension: 'zpl' }],
    seeds: SEEDS,
    subscriptions: SOURCES.map(s => ({
      id: subscriptionId(s), name: s.name, description: s.description, device: s.device, deviceGatewayDeviceId: `${GATEWAY}.${s.device}`,
      deviceSubscriptionTypeId: s.subType, configuration: s.configuration, exists: s.exists, flowId: signalFlowId(s)
    })),
    printer: { ...cfg.printer, gateway: GATEWAY }
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pkg = build();
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'fuuz-labels.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log(`dist/fuuz-labels.json: ${pkg.flows.length} flows (${pkg.flows.map(f => f.id).join(', ')}), screen ${pkg.screens[0].id} (canvas page ${(pkg.screens[0].version.design.components[0].props.inlineWebFlows[0] ? 'with its bridge flow' : '')}), ${pkg.customFields.length} custom fields, ${pkg.seeds.length} sample formats`);
}
