/*
 * pages.mjs: every page a course step links to ("Open the page"), as a path relative to the tenant.
 *
 * confirmed: true   the route is created by a package in this repo (sims/fuuz/labels, this package), so the path is known.
 * confirmed: false  a Fuuz platform page. The path follows the platform's /<moduleGroup>/<module>/<pluralModel> pattern
 *                   (seen on routes such as /system/testing/productionHistories and the Package Builder editor
 *                   /system/configuration/packageDefinitionEditor/<id>), but it has not been opened on the target
 *                   tenant. The install session confirms or corrects each one and flips the flag here and in the steps.
 *
 * A step's front matter repeats `deepLink` and `routeConfirmed` so it reads on its own; test/content.test.mjs holds them
 * to this table.
 */
export const PAGES = {
  bootcampLanding: { title: 'Bootcamp 301', path: '/bootcamp301/bootcampLanding', confirmed: true },
  bootcampCourseViewer: { title: 'Bootcamp 301 Course', path: '/bootcamp301/bootcampCourseViewer', confirmed: true },
  labelDesigns: { title: 'Label Designs', path: '/simsLabels/plantSimLabelDesigns', confirmed: true },
  deviceGateways: { title: 'Device Gateways', path: '/system/internetOfThings/deviceGateways', confirmed: false },
  devices: { title: 'Devices', path: '/system/internetOfThings/devices', confirmed: false },
  deviceSubscriptions: { title: 'Device Subscriptions', path: '/system/internetOfThings/deviceSubscriptions', confirmed: false },
  eventExplorer: { title: 'Event Explorer', path: '/system/internetOfThings/eventExplorer', confirmed: false },
  dataFlows: { title: 'Data Flows', path: '/system/orchestration/dataFlows', confirmed: false },
  dataFlowSchedules: { title: 'Data Flow Schedules', path: '/system/orchestration/dataFlowSchedules', confirmed: false },
  dataMappings: { title: 'Data Mappings', path: '/system/orchestration/dataMappings', confirmed: false },
  connections: { title: 'Connections', path: '/system/integration/connections', confirmed: false },
  notificationChannels: { title: 'Notification Channels', path: '/system/notifications/notificationChannels', confirmed: false },
  recipients: { title: 'Recipients', path: '/system/notifications/recipients', confirmed: false },
  installedPackages: { title: 'Installed Packages', path: '/system/configuration/installedPackages', confirmed: false },
  roles: { title: 'Roles', path: '/system/accessControl/roles', confirmed: false }
};

/* a deep link is a tenant-relative path: one leading slash, path segments of letters, digits, - and _, an optional query */
export const DEEP_LINK = /^\/[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*(\?[A-Za-z0-9_=&.-]+)?$/;
