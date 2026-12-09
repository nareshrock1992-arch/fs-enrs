// Business-report labels on a Menu (gather) node.
//
// A Menu node may carry `report_category` (e.g. "Language") and `report_labels`
// ({ "1": "English", "2": "Arabic" }). When the caller picks a labelled key, the
// IVR engine sets four channel variables so fs-cc can store the call's labels:
//   cx_tag_<K>      the label            cx_digit_<K>    the key pressed
//   cx_tagname_<K>  the category name    cx_tagmenu_<K>  the flow name
// <K> is derived from the category once, here (not in Lua).
//
// The executor reads the flow as JSON at call time, so these values reach Lua as
// DATA (a decoded string table), never as Lua source: quotes, newlines or "]]" in a
// label cannot change the script. Every string is also cleaned here (control
// characters removed, length capped) before it is handed to the engine.

export const REPORT_CATEGORY_RE = /^[\p{L}\p{N} &-]*$/u;   // empty = not reported
export const REPORT_KEY_RE = /^[0-9*#]$/;
// eslint-disable-next-line no-control-regex
export const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** K = lower-cased category, every run of non [a-z0-9] -> "_", trimmed "_", max 32 chars. */
export function reportCategoryKey(category) {
  const k = String(category ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
    .replace(/_+$/g, '');
  return k;
}

function clean(v, max) {
  // eslint-disable-next-line no-control-regex
  return String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim().slice(0, max);
}

/**
 * The tags the engine sets for one gather node, or null when it reports nothing.
 * Returns { [key]: { k, label, digit, category, menu } } for each labelled key that
 * is also an option of the node.
 */
export function buildGatherReportTags(node, flowName) {
  if (!node || node.type !== 'gather') return null;
  const category = clean(node.report_category, 40);
  if (!category) return null;
  const k = reportCategoryKey(category);
  if (!k) return null;
  const labels = node.report_labels;
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return null;
  const branches = node.branches && typeof node.branches === 'object' ? node.branches : {};
  const menu = clean(flowName, 128);
  const out = {};
  for (const key of Object.keys(labels)) {
    if (!REPORT_KEY_RE.test(key) || !Object.prototype.hasOwnProperty.call(branches, key)) continue;
    const label = clean(labels[key], 64);
    if (!label) continue;
    out[key] = { k, label, digit: key, category, menu };
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Adds `report_tags` to labelled gather nodes of a published graph (call-time copy;
 * nothing is stored). Graphs and nodes without a category are returned untouched.
 */
export function withReportTags(nodes, flowName) {
  if (!nodes || typeof nodes !== 'object') return nodes;
  let result = nodes;
  for (const [id, node] of Object.entries(nodes)) {
    const tags = buildGatherReportTags(node, flowName);
    if (!tags) continue;
    if (result === nodes) result = { ...nodes };
    result[id] = { ...node, report_tags: tags };
  }
  return result;
}
