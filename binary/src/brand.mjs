/*
 * brand.mjs: the app's name, in one place. APP_NAME is what people see (page title, home page,
 * shortcut names, the macOS app's name). APP_ID is the plain-ASCII form for machine-facing names
 * (file names, the bundle id, hostnames). The command stays `fuuz-sim`. People-facing text writes Kōjō with
 * its macrons; anything a machine matches on stays plain kojo.
 */
export const APP_NAME = 'Fuuz Kōjō';
/* the name with its long vowels: kōjō (工場) is Japanese for factory; "kojo" alone reads as other words */
export const APP_SHORT = 'Kōjō';
export const APP_MEANING = 'Kōjō (工場) is Japanese for factory.';
export const APP_ID = 'kojo';
export const BUNDLE_ID = 'com.fuuz.' + APP_ID;
export const TAGLINE = 'Simulated plants for Fuuz';
/* earlier names of this app's shortcuts, so installing removes them and uninstalling finds them */
export const LEGACY_BUNDLE_IDS = ['com.fuuz.fuuz-sim'];
