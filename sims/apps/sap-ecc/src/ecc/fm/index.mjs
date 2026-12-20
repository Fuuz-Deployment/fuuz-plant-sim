/*
 * The RFC-enabled function modules the simulator implements. Each entry:
 *   { name, text, write?, params: [{ name, dir: I|E|C|T, struct | type: 'C 18' | 'P 13.3' …, optional?, default?, text? }],
 *     exceptions?: [...], fn(ctx) -> { exportName: value, tableName: rows } }
 * ctx: { p (imports and tables, converted), conn, sys, luw, store, now, settings, testrun? }
 */
import basis from './basis.mjs';
import material from './material.mjs';
import prodord from './prodord.mjs';
import goodsmvt from './goodsmvt.mjs';
import sales from './sales.mjs';

export const FUNCTIONS = [...basis, ...material, ...prodord, ...goodsmvt, ...sales];
