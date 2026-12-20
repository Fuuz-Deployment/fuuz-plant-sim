/*
 * The RFC-enabled function modules the simulator implements. Each entry:
 *   { name, text, write?, params: [{ name, dir: I|E|C|T, struct | type: 'C 18' | 'P 13.3' …, optional?, default?, text? }],
 *     exceptions?: [...], fn(ctx) -> { exportName: value, tableName: rows } }
 * ctx: { p (imports and tables, converted), conn, sys, luw, store, now, settings, testrun? }
 */
import basis from './basis.ts';
import material from './material.ts';
import prodord from './prodord.ts';
import goodsmvt from './goodsmvt.ts';
import sales from './sales.ts';

import type { FunctionSpec } from './define.ts';

export const FUNCTIONS: FunctionSpec[] = [...basis, ...material, ...prodord, ...goodsmvt, ...sales];
