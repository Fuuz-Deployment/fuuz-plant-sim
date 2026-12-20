/*
 * How a function module is written down: fm({ name, text, write?, commits?, params, exceptions?, fn }).
 * The params list types ctx.p for fn: scalars by their ABAP type ('C 18' a string, 'P 13.3' / 'I 10' a number),
 * structures by their DDIC row, TABLES parameters as arrays of rows. EXPORTING parameters are not in ctx.p.
 */
import type { AbapType, StructName, StructRow, Value } from '../ddic.ts';
import type { Luw, Store } from '../store.ts';
import type { Conn, EccConfig, EccSystem } from '../system.ts';

export type Dir = 'I' | 'E' | 'C' | 'T';
export type ScalarSpec = `${AbapType} ${number}`;
interface ParamBase { readonly name: string; readonly dir: Dir; readonly optional?: boolean; readonly default?: Value; readonly text?: string }
export type ParamSpec = (ParamBase & { readonly struct: StructName; readonly type?: never }) | (ParamBase & { readonly type: ScalarSpec; readonly struct?: never });

type ScalarValue<T> = T extends `${'P' | 'I'} ${string}` ? number : string;
type ParamValue<D> = D extends { dir: 'T'; struct: infer S extends StructName } ? StructRow<S>[]
  : D extends { struct: infer S extends StructName } ? StructRow<S>
    : D extends { type: infer T } ? ScalarValue<T> : never;
/* the imports (IMPORTING, CHANGING, TABLES) as fn sees them, converted and with their defaults */
export type ParamsOf<P extends readonly ParamSpec[]> = { [D in P[number] as D extends { dir: 'E' } ? never : D['name']]: ParamValue<D> };

/* what fn gets */
export interface FmCtx<P> {
  p: P;
  conn: Conn;
  sys: EccSystem;
  luw: Luw;
  store: Store;
  now: Date;
  settings: EccConfig;
  testrun?: boolean | undefined;
}
/* what fn returns: exportName -> value, tableName -> rows (converted on the way out) */
export type FmOut = Readonly<Record<string, unknown>>;

interface FmBase {
  readonly name: string;
  readonly text: string;
  /* a posting BAPI (display users get an authority RETURN; abapMessageRate applies) */
  readonly write?: boolean;
  /* ends with its own COMMIT WORK */
  readonly commits?: boolean;
  readonly exceptions?: readonly string[];
}
export interface FmSpec<P extends readonly ParamSpec[]> extends FmBase {
  readonly params: P;
  fn(ctx: FmCtx<ParamsOf<P>>): FmOut | void;
}
/* a function module with its parameter types erased (the registry holds these) */
export interface FunctionSpec extends FmBase {
  readonly params: readonly ParamSpec[];
  fn(ctx: FmCtx<Readonly<Record<string, unknown>>>): FmOut | void;
}

/* a function module definition: types ctx.p from the params, then joins the registry's erased list */
export const fm = <const P extends readonly ParamSpec[]>(def: FmSpec<P>): FunctionSpec => def as unknown as FunctionSpec;
