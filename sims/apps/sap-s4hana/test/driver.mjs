/* The simulator's test helpers (factory-sim-sap-s4hana test/lib.mjs, fetched into .sims) with the HTTP Client driver
 * emulated as the Fuuz gateway runs it: a non-2xx status comes back as an HttpError with the response in
 * error.jse_info.response, not as a response. */
import { httpClientDevice as plain } from '../../../.sims/sap-s4hana/test/lib.mjs';
export { start, imStock } from '../../../.sims/sap-s4hana/test/lib.mjs';

export function httpClientDevice(...args) {
  const call = plain(...args);
  return async (...a) => {
    const r = await call(...a);
    const res = r && r.response;
    if (!res || (res.statusCode >= 200 && res.statusCode < 300)) { return r; }
    return { error: { name: 'HttpError', message: `HTTP ${res.statusCode}`, jse_info: { response: res } } };
  };
}
