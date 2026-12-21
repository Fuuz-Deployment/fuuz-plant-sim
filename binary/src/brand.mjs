/*
 * brand.mjs: the app's name, in one place. APP_NAME is what people see (page title, home page,
 * shortcut names, the macOS app's name). APP_ID is the plain-ASCII form for machine-facing names
 * (file names, the bundle id). The command stays `fuuz-sim`.
 */
export const APP_NAME = 'Fuuz Kojo';
export const APP_ID = 'kojo';
export const BUNDLE_ID = 'com.fuuz.' + APP_ID;
export const TAGLINE = 'Simulated plants for Fuuz';
/* earlier names of this app's shortcuts, so installing removes them and uninstalling finds them */
export const LEGACY_BUNDLE_IDS = ['com.fuuz.fuuz-sim'];
