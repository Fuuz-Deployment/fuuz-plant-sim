/*
 * pages.mjs: every page a course step links to ("Open the page"), as a path relative to the tenant.
 *
 * confirmed: true   the path was opened on bootcamp301Sandbox (build.mfgx, platform 2026.12.0, 2026-12-03) and showed
 *                   that page, or the route is created by a package in this repo (sims/fuuz/labels, this package).
 * confirmed: false  not opened yet on a tenant. The install session confirms or corrects it and flips the flag here and
 *                   in the steps.
 *
 * Platform pages do not all follow /<moduleGroup>/<module>/<pluralModel>: schedules are dataFlowSchedulesEditor,
 * notification channels and recipients sit under internetOfThings (recipients as /Recipient), Event Explorer under
 * orchestration, roles under configuration. Device subscriptions have no list page: they are the Subscriptions tab of
 * a device (?component=DeviceSubscriptionNestedTable opens it), so that link names the device the course uses.
 *
 * A step's front matter repeats `deepLink` and `routeConfirmed` so it reads on its own; test/content.test.mjs holds them
 * to this table (the query string of a step's deepLink is not part of the page path).
 */
export const PAGES = {
  bootcampLanding: { title: 'Bootcamp 301', path: '/bootcamp301/bootcampLanding', confirmed: true },
  bootcampCourseViewer: { title: 'Bootcamp 301 Course', path: '/bootcamp301/bootcampCourseViewer', confirmed: true },
  labelDesigns: { title: 'Label Designs', path: '/simsLabels/plantSimLabelDesigns', confirmed: true },
  deviceGateways: { title: 'Device Gateways', path: '/system/internetOfThings/deviceGateways', confirmed: true },
  deviceDrivers: { title: 'Device Drivers', path: '/system/internetOfThings/deviceDrivers', confirmed: true },
  devices: { title: 'Devices', path: '/system/internetOfThings/devices', confirmed: true },
  deviceSubscriptions: { title: 'Device Subscriptions', path: '/system/internetOfThings/devices/simsMesOpcua', confirmed: true },
  eventExplorer: { title: 'Event Explorer', path: '/system/orchestration/eventExplorer', confirmed: true },
  dataFlows: { title: 'Data Flows', path: '/system/orchestration/dataFlows', confirmed: true },
  dataFlowSchedules: { title: 'Data Flow Schedules', path: '/system/orchestration/dataFlowSchedulesEditor', confirmed: true },
  dataMappings: { title: 'Data Mappings', path: '/system/orchestration/dataMappings', confirmed: true },
  connections: { title: 'Connections', path: '/system/integration/connections', confirmed: true },
  notificationChannels: { title: 'Notification Channels', path: '/system/internetOfThings/notificationChannels', confirmed: true },
  recipients: { title: 'Recipients', path: '/system/internetOfThings/Recipient', confirmed: true },
  installedPackages: { title: 'Installed Packages', path: '/system/configuration/installedPackages', confirmed: true },
  roles: { title: 'Roles', path: '/system/configuration/roles', confirmed: true },
  appUsers: { title: 'App Users', path: '/system/accessControl/users', confirmed: true },
  dataModels: { title: 'Data Models', path: '/system/dataModeling/dataModels', confirmed: true },
  savedScripts: { title: 'Saved Scripts', path: '/system/orchestration/savedTransforms', confirmed: true }
};

/* a deep link is a tenant-relative path: one leading slash, path segments of letters, digits, - and _, an optional query */
export const DEEP_LINK = /^\/[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*(\?[A-Za-z0-9_=&.-]+)?$/;
