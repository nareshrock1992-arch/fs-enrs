/**
 * Dialplan ownership (R1, owner decisions 1, 5, 6 and R1 review §10.1).
 *
 * Classes:
 *   customer     — the customer's own configuration (DEFAULT whenever anything is unclear)
 *   sample       — stock FreeSWITCH sample/demo configuration (full signature match only)
 *   enrs         — FS-ENRS-managed: carries a valid FS-ENRS ownership marker
 *   enrs-legacy  — written by FS-ENRS before markers existed (enrs_ivr.xml, recognised gateway files);
 *                  stays operational through its own pipeline but is NOT writable through any other path
 *   fscc         — FS-CC-managed (autoload_configs/callcenter.conf.xml; future FS-CC-marked files)
 *
 * Write permission is granted ONLY by a valid FS-ENRS marker (owner=fs-enrs, matching checksum). Classification by
 * name or path never grants write permission. R1 itself writes no marked files.
 */
import crypto from 'crypto';
import { matchStockFile, isStockEntry } from '../catalogs/freeswitchSampleCatalog.js';

export const OWNER = Object.freeze({
  CUSTOMER: 'customer',
  SAMPLE: 'sample',
  ENRS: 'enrs',
  ENRS_LEGACY: 'enrs-legacy',
  FSCC: 'fscc',
});

const MARKER_OWNERS = { 'fs-enrs': OWNER.ENRS, 'fs-cc': OWNER.FSCC };
// The marker must be the first XML comment, before any element (an XML declaration may precede it).
const MARKER_RE = /^\s*(?:<\?xml[^>]*\?>\s*)?<!--\s*MANAGED BY (FS-ENRS|FS-CC)\.([\s\S]*?)-->/;

const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

/** Content without the leading ownership marker comment, normalised for hashing. */
export function bodyOf(content) {
  return String(content ?? '').replace(MARKER_RE, '').replace(/\r\n/g, '\n').trim();
}

/** Ownership marker text for a managed file (written by later phases; used by tests now). */
export function formatMarker({ owner = 'fs-enrs', kind, version, generated, body }) {
  const who = owner === 'fs-cc' ? 'FS-CC' : 'FS-ENRS';
  return `<!-- MANAGED BY ${who}. Do not edit: changes are overwritten.\n` +
    `     owner=${owner} kind=${kind} version=${version} generated=${generated} sha256=${sha256(bodyOf(body))} -->`;
}

/**
 * Parse the ownership marker at the top of a file.
 * @returns {{ owner: string, kind?: string, version?: string, generated?: string, sha256?: string,
 *             checksumValid: boolean } | null}
 */
export function parseMarker(content) {
  const m = MARKER_RE.exec(String(content ?? ''));
  if (!m) return null;
  const fields = {};
  for (const [, k, v] of m[2].matchAll(/([a-z][a-z0-9]*)=(\S+)/g)) fields[k] = v;
  const owner = fields.owner || (m[1] === 'FS-CC' ? 'fs-cc' : 'fs-enrs');
  return {
    owner,
    kind: fields.kind,
    version: fields.version,
    generated: fields.generated,
    sha256: fields.sha256,
    checksumValid: Boolean(fields.sha256) && fields.sha256 === sha256(bodyOf(content)),
  };
}

/** Path normalised to forward slashes, relative part starting at a known FreeSWITCH config folder when present. */
function relTail(filePath) {
  const p = String(filePath ?? '').replace(/\\/g, '/');
  // QA ARCH-3: only a WHOLE folder name counts ("mydialplan/" is not "dialplan/"), and the anchor nearest to the
  // file wins (so /opt/dialplan/conf/autoload_configs/x.xml is an autoload_configs file, not a dialplan file).
  let best = -1;
  for (const m of p.matchAll(/(?:^|\/)(dialplan|autoload_configs|sip_profiles)\//g)) {
    best = Math.max(best, m.index + (m[0].startsWith('/') ? 1 : 0));
  }
  return best >= 0 ? p.slice(best) : p;
}

/** True for a path inside a FreeSWITCH dialplan directory. */
export function isDialplanPath(filePath) {
  return relTail(filePath).startsWith('dialplan/');
}

/**
 * Classify a configuration file.
 * @param {string} filePath  absolute or relative path
 * @param {string} content   current file content
 * @param {object} [ctx]
 * @param {object[]} [ctx.entries]       parsed enabled extension nodes (needed for the sample check)
 * @param {Set<string>} [ctx.gatewayNames] names of FS-ENRS tenant gateways (sip_gateways.name)
 * @returns {{ owner: string, reason: string, writable: boolean, drift?: boolean, marker?: object }}
 */
export function classifyFile(filePath, content, ctx = {}) {
  const rel = relTail(filePath);
  const base = rel.split('/').pop();
  const marker = parseMarker(content);

  if (marker) {
    const owner = MARKER_OWNERS[marker.owner] || OWNER.CUSTOMER;
    if (!marker.checksumValid) {
      return { owner, reason: 'marker present but the file was changed by hand (drift)', writable: false, drift: true, marker };
    }
    return {
      owner,
      reason: `ownership marker (owner=${marker.owner})`,
      writable: owner === OWNER.ENRS,
      marker,
    };
  }

  if (rel === 'autoload_configs/callcenter.conf.xml') {
    return { owner: OWNER.FSCC, reason: 'FS-CC queue file (decision 6)', writable: false };
  }
  if (rel.startsWith('dialplan/') && base === 'enrs_ivr.xml') {
    return { owner: OWNER.ENRS_LEGACY, reason: 'IVR file written by the FS-ENRS IVR pipeline (no marker yet)', writable: false };
  }
  if (rel.startsWith('sip_profiles/') && ctx.gatewayNames?.has(base.replace(/\.xml$/, ''))) {
    return { owner: OWNER.ENRS_LEGACY, reason: 'gateway file of an FS-ENRS tenant gateway (no marker yet)', writable: false };
  }
  if (rel.startsWith('dialplan/')) {
    const stock = matchStockFile(rel, ctx.entries);
    if (stock === 'sample') return { owner: OWNER.SAMPLE, reason: 'matches the stock FreeSWITCH file exactly', writable: false };
    if (stock === 'based-on-sample') return { owner: OWNER.CUSTOMER, reason: 'stock file name, but content differs (customer based on sample)', writable: false };
  }
  return { owner: OWNER.CUSTOMER, reason: 'no FS-ENRS marker (default: customer)', writable: false };
}

/**
 * Classify one live dialplan entry (from xml_locate — no file information).
 * @param {object} ext parsed extension node
 * @param {object} [ctx]
 * @param {string} [ctx.context]                 context name
 * @param {Set<string>} [ctx.generatedNames]     enrs_* names FS-ENRS really generated (e.g. enrs_ivr_<bound number>)
 * @param {Set<string>} [ctx.fsccNames]          fscc_* names FS-CC really generated
 * @returns {{ owner: string, reason: string, flags: string[] }}
 */
export function classifyEntry(ext, ctx = {}) {
  const name = ext?.name ?? '';
  const flags = [];
  if (name.startsWith('enrs_')) {
    if (ctx.generatedNames?.has(name)) {
      return { owner: name.startsWith('enrs_ivr_') ? OWNER.ENRS_LEGACY : OWNER.ENRS, reason: 'generated by FS-ENRS', flags };
    }
    flags.push('unverified-managed-name');
  } else if (name.startsWith('fscc_')) {
    if (ctx.fsccNames?.has(name)) return { owner: OWNER.FSCC, reason: 'generated by FS-CC', flags };
    flags.push('unverified-managed-name');
  }
  if (isStockEntry(ext, ctx.context)) {
    return { owner: OWNER.SAMPLE, reason: 'matches a stock FreeSWITCH entry exactly', flags };
  }
  return {
    owner: OWNER.CUSTOMER,
    reason: flags.length ? 'managed-looking name not generated by FS-ENRS/FS-CC — treated as customer' : 'customer entry',
    flags,
  };
}

/** Customer-facing error for any refused write. */
export function readOnlyError(filePath, classification) {
  const who = {
    [OWNER.CUSTOMER]: 'a customer-owned',
    [OWNER.SAMPLE]: 'a FreeSWITCH sample',
    [OWNER.ENRS_LEGACY]: 'an FS-ENRS legacy (unmarked)',
    [OWNER.FSCC]: 'an FS-CC-managed',
    [OWNER.ENRS]: 'an FS-ENRS-managed',
  }[classification?.owner] || 'a non-managed';
  const drift = classification?.drift ? ' It carries an ownership marker but was changed by hand (drift).' : '';
  const message =
    `${relTail(filePath)} is ${who} dialplan file and is view-only in FS-ENRS.${drift} ` +
    'FS-ENRS changes only files it manages; customer configuration is never rewritten.';
  return Object.assign(new Error(message), {
    status: 403,
    statusCode: 403,
    code: 'READ_ONLY_CUSTOMER_FILE',
    ownership: classification,
    httpBody: { error: message, code: 'READ_ONLY_CUSTOMER_FILE', owner: classification?.owner ?? null },
  });
}
