/* custom-fields.mjs: the 13 DocumentDesign custom fields. labelsSeed creates the missing ones; package.mjs --emit lists them all. */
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
