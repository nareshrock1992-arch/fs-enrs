/**
 * D4 — the one secret-field rule of Config Center (owner-approved plan
 * FS-ENGINEERING/feature-briefs/enrs-d4-config-center-secrets.md §2.1, §2.3; decisions D4-b, D4-c).
 *
 * Which values are secret:
 *   1. Catalog first: a parameter the provider's catalog knows is secret only when it is marked `sensitive: true`
 *      (ESL password, gateway password, conference pin / moderator-pin, vars default_password). A catalog entry
 *      without the flag is not secret (so conference pin-retries / pin-sound stay visible).
 *   2. Name rule for everything else (raw or unknown files, dial-string variables such as
 *      {sip_auth_password=…}): the name contains "password", "passphrase" or "secret", has "pin" as a whole word
 *      (pin, moderator-pin, conference_pin_number — not ping, spin or pinned) or ends in "-key" / "_key".
 *
 * What is masked: the VALUE is replaced by MASK ("••••"); names, structure and every other value stay as they are,
 * so the masked text is still searchable (media-deletion and gateway-removal checks read config_versions.xml_content).
 *   - <… name="SECRET" … value="X" …>       (param / variable, any attribute order, single or double quotes)
 *   - <… SECRET="X" …>                      (an attribute that itself has a secret name)
 *   - SECRET=X inside attribute values and in free text: X-PRE-PROCESS data="default_password=X", dial strings
 *     {sip_auth_password=X,…}sofia/gateway/<name>/…, [leg vars], diff lines "+ default_password=X [enabled]".
 *     Inside an attribute X ends at "," "}" "]", the end of the value or before the next " name="; in free text
 *     also at a space or quote.
 *   - diff lines "~ SECRET: "old" → "new"" become "~ SECRET: •••• (changed)".
 * Masking is idempotent (masking a masked text changes nothing) and never throws.
 *
 * Also here: putting the live value back for a masked field the admin left unchanged (restoreMaskedChanges), and
 * countMasks for the final guard "never write •••• to a file".
 */

import { varsCatalog } from '../catalogs/varsCatalog.js';
import { eventSocketCatalog } from '../catalogs/eventSocketCatalog.js';
import { sofiaCatalog } from '../catalogs/sofiaCatalog.js';
import { switchCatalog } from '../catalogs/switchCatalog.js';
import { conferenceCatalog } from '../catalogs/conferenceCatalog.js';
import { gatewayCatalog } from '../catalogs/gatewayCatalog.js';

export const MASK = '••••';
export const MASK_CHANGED = `${MASK} (changed)`;
const PROFILE_SEP = '___';   // conference keys: <profile>___<param>

const CATALOGS = Object.freeze({
  vars: varsCatalog,
  'event-socket': eventSocketCatalog,
  'sip-profiles': sofiaCatalog,
  'switch-core': switchCatalog,
  conference: conferenceCatalog,
});

function catalogOf(providerId) {
  const id = String(providerId ?? '');
  if (id.startsWith('gateway:')) return gatewayCatalog;
  return Object.hasOwn(CATALOGS, id) ? CATALOGS[id] : null;
}

/** The name rule alone (no catalog). */
export function isSecretName(name) {
  const n = String(name ?? '').toLowerCase();
  if (!n) return false;
  if (/password|passphrase|secret/.test(n)) return true;
  const tokens = n.split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.includes('pin')) return true;
  return tokens.length > 1 && tokens[tokens.length - 1] === 'key' && /[-_]key$/.test(n);
}

/** Is this parameter of this provider secret? Catalog first, then the name rule. */
export function isSecretField(providerId, key) {
  const k = String(key ?? '');
  const param = k.includes(PROFILE_SEP) ? k.slice(k.lastIndexOf(PROFILE_SEP) + PROFILE_SEP.length) : k;
  const catalog = catalogOf(providerId);
  if (catalog && Object.hasOwn(catalog, param)) return catalog[param]?.sensitive === true;
  return isSecretName(param);
}

// ── Scanning ──────────────────────────────────────────────────────────────────

// A start or empty-element tag; quoted attribute values may hold ">" (quote-aware, no nested quantifiers).
const TAG_RE = /<[A-Za-z](?:[^<>"']|"[^"]*"|'[^']*')*>/g;
const ATTR_RE = /([A-Za-z_][\w:.-]*)(\s*=\s*)(?:"([^"]*)"|'([^']*)')/g;
// name=value inside an attribute value / in free text. Group 1: boundary, 2: name, 3: "=", 4: value.
// Inside an attribute a value may hold spaces; it ends at "," "}" "]", the end, or before the next " name=".
const INLINE_ATTR = /(^|[\s{,[;|(^:!])([A-Za-z_][\w.-]*)(\s*=\s*)("[^"]*"|'[^']*'|(?:(?!\s+[A-Za-z_][\w.-]*\s*=)[^,}\]])*)/g;
const INLINE_FREE = /(^|[\s{,[;|(^:!])([A-Za-z_][\w.-]*)(\s*=\s*)("[^"]*"|'[^']*'|[^\s,}\]"'<>;]*)/g;

const unquote = (v) => (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.endsWith(v[0]) ? v.slice(1, -1) : v);
const requote = (original, inner) => (original.length >= 2 && (original[0] === '"' || original[0] === "'") && original.endsWith(original[0])
  ? `${original[0]}${inner}${original[0]}` : inner);

function maskInline(text, providerId, mode, collect) {
  const re = mode === 'attr' ? INLINE_ATTR : INLINE_FREE;
  re.lastIndex = 0;
  const s = String(text);
  return s.replace(re, (m, pre, key, eq, val) => {
    const inner = unquote(val);
    if (inner === '' || !isSecretField(providerId, key)) return m;
    if (inner === MASK) { collect?.maskHits?.push(key); return m; }
    if (collect) collect.push({ key, value: inner });
    return `${pre}${key}${eq}${requote(val, MASK)}`;
  });
}

// Conference app data "room@profile+PIN+flags{…}": the PIN (second "+" part, unless it is the flags) is secret.
const CONF_DATA = /^([^+]*)\+(?!flags\{)([^+{]+)((?:\+[\s\S]*)?)$/;

/** Dialplan conference data with its PIN masked: "1000@default+1234+flags{mute}" → "1000@default+••••+flags{mute}". */
export function maskConferenceData(data) {
  if (typeof data !== 'string') return data;
  const m = CONF_DATA.exec(data);
  return m && m[2] !== MASK ? `${m[1]}+${MASK}${m[3]}` : data;
}

/** The live PIN back into masked conference data — only when the room / profile and the flags are unchanged. */
export function unmaskConferenceData(value, live) {
  if (typeof value !== 'string' || typeof live !== 'string') return value;
  const v = CONF_DATA.exec(value);
  const l = CONF_DATA.exec(live);
  if (!v || v[2] !== MASK || !l || l[2] === MASK) return value;
  return v[1] === l[1] && v[3] === l[3] ? `${v[1]}+${l[2]}${v[3]}` : value;
}

const isConferenceApp = (name) => String(name ?? '').trim().toLowerCase() === 'conference';

/** Where an attribute value sits: the element (action / anti-action / condition …) and its application. */
function tagScope(tag) {
  const name = (/^<([A-Za-z][\w:.-]*)/.exec(tag)?.[1] ?? '').toLowerCase();
  const app = [...tag.matchAll(ATTR_RE)].find((a) => a[1].toLowerCase() === 'application');
  return { tag: name, app: app ? String(app[3] ?? app[4]).trim().toLowerCase() : null };
}

function maskTag(tag, providerId, collect) {
  const attrs = [...tag.matchAll(ATTR_RE)];
  const nameAttr = attrs.find((a) => a[1].toLowerCase() === 'name');
  const pairName = nameAttr ? (nameAttr[3] ?? nameAttr[4]) : null;
  const secretPair = pairName != null && isSecretField(providerId, pairName);
  const appAttr = attrs.find((a) => a[1].toLowerCase() === 'application');
  const conference = appAttr ? isConferenceApp(appAttr[3] ?? appAttr[4]) : false;
  return tag.replace(ATTR_RE, (m, attr, eq, dq, sq) => {
    const val = dq ?? sq;
    const q = dq !== undefined ? '"' : "'";
    const lower = attr.toLowerCase();
    if (val === '') return m;
    const secretPos = (secretPair && lower === 'value') || (lower !== 'name' && isSecretName(attr));
    if (val === MASK) {
      if (secretPos) collect?.maskHits?.push(secretPair && lower === 'value' ? pairName : attr);
      return m;
    }
    if (conference && lower === 'data') {
      if (CONF_DATA.exec(val)?.[2] === MASK) collect?.maskHits?.push('conference-pin');
      const masked = maskConferenceData(maskInline(val, providerId, 'attr', collect));
      return masked === val ? m : `${attr}${eq}${q}${masked}${q}`;
    }
    if (secretPos) {
      if (collect) collect.push({ key: secretPair && lower === 'value' ? pairName : attr, value: val });
      return `${attr}${eq}${q}${MASK}${q}`;
    }
    const masked = maskInline(val, providerId, 'attr', collect);
    return masked === val ? m : `${attr}${eq}${q}${masked}${q}`;
  });
}

/**
 * Text (a whole FreeSWITCH file, a raw line, a step output) with every secret value replaced by MASK.
 * @param {string} text
 * @param {string|null} providerId  selects the catalog (e.g. 'event-socket', 'gateway:external:x'); null = name rule only
 * @param {Array} [collect]         receives { key, value } for every masked value (internal use)
 */
export function maskText(text, providerId = null, collect = undefined) {
  if (typeof text !== 'string' || text === '') return text;
  let out = '';
  let last = 0;
  TAG_RE.lastIndex = 0;
  for (const m of text.matchAll(TAG_RE)) {
    out += maskInline(text.slice(last, m.index), providerId, 'free', collect);
    out += maskTag(m[0], providerId, collect);
    last = m.index + m[0].length;
  }
  out += maskInline(text.slice(last), providerId, 'free', collect);
  return out;
}

/** One attribute value (dialplan action data, a condition expression, a flat entry value) masked. */
export function maskValue(value, providerId = null) {
  return typeof value === 'string' && value !== '' ? maskInline(value, providerId, 'attr') : value;
}

const DIFF_CHANGE = /^(\s*~ )(\S+?)(: )"[\s\S]*" → "[\s\S]*"$/;
const DIFF_ADD = /^(\s*\+ )([^=\s]+)=([\s\S]*?)( \[(?:enabled|disabled)\])$/;

/** A provider diff (one change per line) with secret values replaced: "~ password: •••• (changed)". */
export function maskDiffLines(diff, providerId = null) {
  if (typeof diff !== 'string' || diff === '') return diff;
  return diff.split('\n').map((line) => {
    const c = DIFF_CHANGE.exec(line);
    if (c && isSecretField(providerId, c[2])) return `${c[1]}${c[2]}${c[3]}${MASK_CHANGED}`;
    const a = DIFF_ADD.exec(line);
    if (a && isSecretField(providerId, a[2])) return `${a[1]}${a[2]}=${a[3] === '' ? '' : MASK}${a[4]}`;
    return maskText(line, providerId);
  }).join('\n');
}

function maskFlatEntry(e, providerId) {
  const secret = isSecretField(providerId, e.key);
  const mv = (v) => (typeof v !== 'string' || v === '' ? v : secret ? MASK : maskValue(v, providerId));
  const out = { ...e, value: mv(e.value) };
  if (Array.isArray(e.alternatives)) {
    out.alternatives = e.alternatives.map((a) => (a && typeof a === 'object' ? { ...a, value: mv(a.value) } : a));
  }
  if (secret) {
    out.sensitive = true;
    out.masked = typeof e.value === 'string' && e.value !== '';
    if (e.metadata && typeof e.metadata === 'object') out.metadata = { ...e.metadata, sensitive: true };
  }
  return out;
}

const RAW_TEXT_PROPS = new Set(['raw', 'text', 'xml', 'content']);

function maskNode(v, providerId, prop) {
  if (typeof v === 'string') return RAW_TEXT_PROPS.has(prop) ? maskText(v, providerId) : maskValue(v, providerId);
  if (Array.isArray(v)) return v.map((x) => maskNode(x, providerId, prop));
  if (v && typeof v === 'object') {
    const out = {};
    const conference = isConferenceApp(v.application);
    for (const [k, x] of Object.entries(v)) {
      out[k] = typeof x === 'string' && x !== '' && isSecretName(k) ? MASK : maskNode(x, providerId, k);
      if (conference && k === 'data') out[k] = maskConferenceData(out[k]);
    }
    return out;
  }
  return v;
}

/**
 * Parsed entries (GET /:providerId) masked: flat entries { key, value, alternatives } get MASK for a secret key
 * plus sensitive: true and masked: true; hierarchical nodes (dialplan) get their data / expressions / raw text
 * masked. Catalog metadata (descriptions, examples, defaults) is left as it is.
 */
export function maskEntries(entries, providerId = null) {
  if (!Array.isArray(entries)) return entries;
  return entries.map((e) => {
    if (!e || typeof e !== 'object') return e;
    if (typeof e.key === 'string' && Object.hasOwn(e, 'value')) return maskFlatEntry(e, providerId);
    return maskNode(e, providerId, null);
  });
}

const VALUE_PROPS = new Set(['value', 'expected', 'actual', 'oldValue', 'newValue']);

/**
 * Any JSON-like value (deploy result, audit row, inspector output) masked: every string through maskDiffLines, a
 * property with a secret name masked whole, and for objects that describe one parameter ({ key, value } /
 * verification checks { key, expected, actual }) the values of a secret key. opts.secrets: known secret values,
 * also scrubbed from every string (maskError).
 */
export function maskDeep(v, providerId = null, opts = {}) {
  if (typeof v === 'string') {
    // Strings can be file text, step output or a stored diff ("~ password: "a" → "b""): the diff rule covers all.
    const t = maskDiffLines(v, providerId);
    return opts.secrets?.length ? maskError(t, { secrets: opts.secrets, providerId }) : t;
  }
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, providerId, opts));
  if (v && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v)) {
    const secretKey = typeof v.key === 'string' && isSecretField(providerId, v.key);
    const conference = isConferenceApp(v.application ?? v.app);
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === 'string' && x !== '' && (isSecretName(k) || (secretKey && VALUE_PROPS.has(k)))) out[k] = MASK;
      else out[k] = maskDeep(x, providerId, opts);
      if (conference && k === 'data') out[k] = maskConferenceData(out[k]);
    }
    return out;
  }
  return v;
}

/** The secret values found in a text (for scrubbing error messages). */
export function secretValuesOf(text, providerId = null) {
  const found = [];
  if (typeof text === 'string') maskText(text, providerId, found);
  return [...new Set(found.map((f) => f.value))].filter((x) => x && x !== MASK);
}

/**
 * Error / warning text masked: the name rule, plus every known secret value (from the files involved) that is at
 * least 4 characters long replaced by MASK.
 */
export function maskError(text, { secrets = [], providerId = null } = {}) {
  if (text == null) return text;
  let t = maskText(String(text), providerId);
  for (const s of [...secrets].filter((x) => typeof x === 'string' && x.length >= 4).sort((a, b) => b.length - a.length)) {
    t = t.split(s).join(MASK);
  }
  return t;
}

/** How often MASK appears in a text (the final guard: a deploy must never add one to a file). */
export function countMasks(text) {
  return typeof text === 'string' && text ? text.split(MASK).length - 1 : 0;
}

/**
 * The final guard: does any secret-value position of this file text hold MASK (found by the same scanner that
 * masks)? Also true when the live file already held a literal •••• there — such a file is never written back.
 */
export function hasMaskedSecret(text, providerId = null) {
  if (typeof text !== 'string' || !text.includes(MASK)) return false;
  const collect = [];
  collect.maskHits = [];
  maskText(text, providerId, collect);
  return collect.maskHits.length > 0;
}

// ── Putting the live value back for an unchanged masked field ─────────────────

/** The secret values of one data value, in order (MASK and empty values not included). */
function secretsInOrder(text, providerId) {
  const found = [];
  maskInline(text, providerId, 'attr', found);
  return found.map((f) => f.value);
}

/**
 * A data value (dial string, set / export data, conference data …) that holds masked name=•••• parts gets the
 * live values back only when the WHOLE value, secrets masked, is identical to exactly ONE live data value of the
 * same element kind and application (secrets masked too). Then both have the same secrets in the same places and
 * each •••• takes the live value at its place. Any other edit of the value — an extra or removed leg, another
 * variable, target or gateway, another order — leaves •••• (and the deploy guard refuses, 422): the admin types
 * the secret again. `live` is the same element's current value (positional; the caller checks the application is
 * unchanged) or the whole current file (add_* / unknown id; `scope` { tag, app } selects the elements).
 */
export function unmaskValue(value, live, providerId, { positional = true, scope = null } = {}) {
  if (typeof value !== 'string' || !value.includes(MASK)) return value;
  const masked = maskValue(value, providerId);
  let candidates = [];
  if (positional) {
    if (typeof live === 'string') candidates = [live];
  } else if (typeof live === 'string') {
    for (const t of live.matchAll(TAG_RE)) {
      const where = tagScope(t[0]);
      if (scope && (where.tag !== scope.tag || where.app !== scope.app)) continue;
      for (const a of t[0].matchAll(ATTR_RE)) candidates.push(a[3] ?? a[4]);
    }
  }
  const matches = candidates.filter((c) => c !== value && c.includes('=') && maskValue(c, providerId) === masked);
  if (matches.length !== 1) return value;
  const liveSecrets = secretsInOrder(matches[0], providerId);
  const re = new RegExp(INLINE_ATTR.source, 'g');
  const places = [...value.matchAll(re)].filter((m) => unquote(m[4]) !== '' && isSecretField(providerId, m[2])).length;
  if (places !== liveSecrets.length) return value;          // e.g. a live literal ••••: no safe 1:1 mapping
  let n = 0;
  return value.replace(new RegExp(INLINE_ATTR.source, 'g'), (m, pre, key, eq, val) => {
    const inner = unquote(val);
    if (inner === '' || !isSecretField(providerId, key)) return m;
    const v = liveSecrets[n++];
    return inner === MASK && v != null ? `${pre}${key}${eq}${requote(val, v)}` : m;
  });
}

/** id → element (extension, condition, action, anti-action, comment, directive) of a parsed hierarchical doc. */
function indexNodes(doc) {
  const byId = new Map();
  const walk = (x, tag) => {
    if (Array.isArray(x)) { x.forEach((y) => walk(y, tag)); return; }
    if (!x || typeof x !== 'object') return;
    if (typeof x.id === 'string' && !byId.has(x.id)) byId.set(x.id, { node: x, tag });
    for (const [k, t] of [['nodes', null], ['conditions', 'condition'], ['actions', 'action'], ['antiActions', 'anti-action']]) {
      if (Array.isArray(x[k])) walk(x[k], t);
    }
  };
  walk(doc?.nodes, null);
  return byId;
}

const appOf = (x) => (typeof x === 'string' && x.trim() ? x.trim().toLowerCase() : null);

/** The element kind a dialplan change op writes: add_anti_action → anti-action, update_condition → condition … */
function opTag(op) {
  const m = /^(?:add|update)_(anti_action|action|condition|extension)$/.exec(String(op ?? ''));
  return m ? m[1].replace('_', '-') : null;
}

function liveFlatValue(parsed, key) {
  const i = parsed?.index?.get?.(key);
  if (i !== undefined && parsed.segments?.[i]?.type === 'entry') return parsed.segments[i].value;
  const e = Array.isArray(parsed?.entries) ? parsed.entries.find((x) => x?.key === key) : null;
  return typeof e?.value === 'string' ? e.value : null;
}

/**
 * Deploy / preview accept "unchanged" for a masked field (plan §2.3): a change that carries MASK gets the live
 * value back from the file on disk. Flat providers: { op:'set', key, value:'••••' } → the live value of key.
 * Hierarchical providers: masked name=•••• parts of a changed field get the value of the same element on disk
 * (update_* by id), else of the whole file when unambiguous. Never invents a value; returns new change objects.
 */
export function restoreMaskedChanges(changes, parsed, rawContent, providerId) {
  if (!Array.isArray(changes)) return changes;
  let nodes = null;
  return changes.map((ch) => {
    if (!ch || typeof ch !== 'object') return ch;
    if (!Object.values(ch).some((x) => typeof x === 'string' && x.includes(MASK))) return ch;
    const out = { ...ch };
    if (typeof ch.key === 'string' && typeof ch.value === 'string' && ch.value.includes(MASK)) {
      const live = liveFlatValue(parsed, ch.key);
      if (ch.value === MASK && isSecretField(providerId, ch.key)) {
        if (live != null) out.value = live;
      } else if (live != null) {
        out.value = unmaskValue(ch.value, live, providerId);
      }
      return out;
    }
    nodes ||= indexNodes(parsed);
    const hit = typeof ch.id === 'string' && /^update_/.test(String(ch.op)) ? nodes.get(ch.id) : null;
    const element = hit?.node ?? null;
    // The application after the change; a secret is only put back into an element with the SAME application
    // (set → log or bridge → log would write the live password into a log line).
    const newApp = appOf(ch.application !== undefined ? ch.application : element?.application);
    if (element && newApp !== appOf(element.application)) return out;     // application changed: •••• stays (422)
    const scope = { tag: hit?.tag ?? opTag(ch.op), app: newApp };
    for (const [k, x] of Object.entries(ch)) {
      if (typeof x !== 'string' || !x.includes(MASK)) continue;
      const own = element && typeof element[k] === 'string' ? element[k] : null;
      const v = own != null && k === 'data' && isConferenceApp(newApp) ? unmaskConferenceData(x, own) : x;
      out[k] = own != null
        ? unmaskValue(v, own, providerId, { positional: true })
        : unmaskValue(v, rawContent, providerId, { positional: false, scope });
    }
    return out;
  });
}
