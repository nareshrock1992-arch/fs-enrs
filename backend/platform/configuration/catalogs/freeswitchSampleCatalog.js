/**
 * freeswitchSampleCatalog — recognises stock FreeSWITCH sample/demo dialplan entries and files.
 *
 * R1 (decision 2.1 / 10.1): these are DETECTION HINTS ONLY. An entry counts as "FreeSWITCH sample" only when its
 * name, every condition (field + expression) and every application match a stock signature exactly. A file counts
 * as sample only when its path matches a stock file AND all its live entries match that file's stock signatures;
 * otherwise it is "customer (based on sample)". Nothing here decides whether an entry is unsafe — that is decided by
 * the applications it runs (dialplanCatalog.securityClassOf).
 */
import { STOCK_ENTRIES, STOCK_FILES } from './freeswitchSampleData.js';

/** Stable signature of a parsed dialplan extension node (DialplanParser shape). */
export function entrySignature(ext) {
  const conds = (ext?.conditions || []).map((c) => [c.field || '', c.expression || '']);
  const apps = (ext?.conditions || []).flatMap((c) =>
    [...(c.actions || []), ...(c.antiActions || [])].map((a) => a.application));
  return JSON.stringify([ext?.name ?? '', conds, apps]);
}

const STOCK_ENTRY_KEYS = new Map(
  Object.entries(STOCK_ENTRIES).map(([ctx, list]) => [ctx, new Set(list.map((s) => JSON.stringify(s)))]),
);
const ANY_CONTEXT_KEYS = new Set([...STOCK_ENTRY_KEYS.values()].flatMap((s) => [...s]));

/**
 * Does this live entry match a stock FreeSWITCH signature exactly?
 * @param {object} ext      parsed extension node
 * @param {string} [ctx]    context name; when given, only that context's stock entries are considered
 */
export function isStockEntry(ext, ctx) {
  const key = entrySignature(ext);
  if (ctx && STOCK_ENTRY_KEYS.has(ctx)) return STOCK_ENTRY_KEYS.get(ctx).has(key);
  return ANY_CONTEXT_KEYS.has(key);
}

/** Normalised path relative to the FreeSWITCH config dir, e.g. "dialplan/default/00_pizza_demo.xml". */
function stockFileKey(relPath) {
  const p = String(relPath || '').replace(/\\/g, '/');
  const i = p.lastIndexOf('dialplan/');
  return i >= 0 ? p.slice(i) : null;
}

/**
 * Classify a dialplan file against the stock catalog.
 * @param {string} relPath   any path containing ".../dialplan/<...>"
 * @param {object[]} entries parsed, enabled extension nodes of the file
 * @returns {'sample'|'based-on-sample'|null}  null = not a stock file name
 */
export function matchStockFile(relPath, entries) {
  const key = stockFileKey(relPath);
  if (!key || !STOCK_FILES[key]) return null;
  const expected = new Set(STOCK_FILES[key].map((s) => JSON.stringify(s)));
  const actual = (entries || []).map(entrySignature);
  const same = actual.length === expected.size && actual.every((k) => expected.has(k));
  return same ? 'sample' : 'based-on-sample';
}

export const _stockFileNames = Object.keys(STOCK_FILES);
