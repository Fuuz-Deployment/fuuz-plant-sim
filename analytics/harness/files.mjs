/*
 * files.mjs — load the algorithm files exactly as the edge flow will: SQL text + declared parameters,
 * and compiled standard JSONata. Nothing else from analytics/ carries logic.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jsonata from 'jsonata';
import { loadSql, bindParams } from './sqlfile.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SQL_DIR = path.join(HERE, '..', 'sql');
export const JSONATA_DIR = path.join(HERE, '..', 'jsonata');

const sqlCache = new Map();
const jCache = new Map();

export function sql(name) {
  if (!sqlCache.has(name)) { sqlCache.set(name, loadSql(fs.readFileSync(path.join(SQL_DIR, name + '.sql'), 'utf8'))); }
  return sqlCache.get(name);
}

/* the questdb driver's query payload */
export function queryPayload(name, ctx) {
  const s = sql(name);
  return { query: s.text, parameters: bindParams(s, ctx) };
}

export function expr(name) {
  if (!jCache.has(name)) { jCache.set(name, jsonata(fs.readFileSync(path.join(JSONATA_DIR, name + '.jsonata'), 'utf8'))); }
  return jCache.get(name);
}

export async function transform(name, input) {
  const out = await expr(name).evaluate(input);
  /* JSONata returns sequences with a non-enumerable `sequence` flag; normalise to plain JSON */
  return out === undefined ? undefined : JSON.parse(JSON.stringify(out));
}

export function reload() { sqlCache.clear(); jCache.clear(); }
