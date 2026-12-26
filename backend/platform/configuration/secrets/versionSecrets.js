/**
 * D4 — exact copies and fingerprints of Config Center versions (plan §2.2, §2.4; decision D4-a).
 *
 * config_versions keeps two copies of every deployed file:
 *   xml_content      the text with secret values masked (searchable, safe to show)
 *   xml_content_enc  the exact text, encrypted with the 0-G2 key (services/secretBox.js), label
 *                    "config_versions.xml_content:v1", bound to the row id and tenant
 *   content_format   'masked+enc-v1' (both copies) · 'masked' (saved without the key: no exact copy) ·
 *                    'legacy-plain' / NULL (written before D4: xml_content is the exact text)
 * Rollback uses only the exact copy and refuses, before writing anything, when there is none.
 *
 * Fingerprints: with the key, keyed (HMAC) fingerprints, so a stored or shown fingerprint of a file that holds a
 * password or PIN does not allow offline guessing of it. Without the key: an HMAC with a random key made when the
 * process starts (never stored) — a plain SHA-256 next to the masked text would let a short PIN be guessed. Such a
 * fingerprint is valid only in this process: after a restart without the key, a page loaded before it reports
 * "changed outside the UI" once (reload the page). A fingerprint is accepted when it matches under the current key,
 * the old key (rotation), this process's key, or plain SHA-256 (pages loaded before D4).
 */

import crypto from 'crypto';
import {
  encryptSecret, decryptSecret, keyedChecksum, keyedChecksumCandidates, sameHex, gatewayKeyAvailable,
} from '../../../src/services/secretBox.js';
import { MASK, countMasks } from './secretFields.js';

export const CONFIG_VERSION_LABEL = 'config_versions.xml_content:v1';
export const CONTENT_FORMAT = Object.freeze({
  ENCRYPTED: 'masked+enc-v1',
  MASKED: 'masked',
  LEGACY: 'legacy-plain',
});

export const plainSha256 = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');

// Without the key: fingerprints keyed with a random per-process key (in memory only).
const PROCESS_CHECKSUM_KEY = crypto.randomBytes(32);
const processChecksum = (text) => crypto.createHmac('sha256', PROCESS_CHECKSUM_KEY).update(String(text), 'utf8').digest('hex');

/** The fingerprint Config Center stores and returns for a file text (keyed; per-process key without the key file). */
export function configChecksum(text) {
  return keyedChecksum(String(text)) ?? processChecksum(text);
}

/** Is this a fingerprint that can be stored next to masked text (keyed, never plain)? Null without the key file. */
export function storedKeyedChecksum(text) {
  return keyedChecksum(String(text));
}

/**
 * Which fingerprints this process writes ('keyed' with the key file, 'process' without it). Stored with every D4
 * deploy / rollback record, so the reconcile can tell them from the plain SHA-256 values written before D4.
 */
export const checksumKind = () => (gatewayKeyAvailable() ? 'keyed' : 'process');

/** Does `expected` describe this text (current key, old key, this process's key, or plain SHA-256)? */
export function checksumMatches(text, expected) {
  if (typeof expected !== 'string' || expected === '') return false;
  const want = expected.trim().toLowerCase();
  return [...keyedChecksumCandidates(String(text)), processChecksum(text), plainSha256(text)].some((c) => sameHex(c, want));
}

export const versionKeyAvailable = () => gatewayKeyAvailable();

/** Encrypt the exact text for one config_versions row. Throws a SecretBoxError without the key. */
export function encryptVersionContent(text, { id, tenantId }) {
  return encryptSecret(String(text), { label: CONFIG_VERSION_LABEL, rowId: id, tenantId: tenantId ?? null });
}

/** Decrypt the exact text of a row ({ id, tenant_id, xml_content_enc }). Throws a SecretBoxError on any failure. */
export function decryptVersionContent(row) {
  return decryptSecret(row.xml_content_enc, { label: CONFIG_VERSION_LABEL, rowId: row.id, tenantId: row.tenant_id ?? null });
}

const isLegacy = (row) => row.content_format == null || row.content_format === CONTENT_FORMAT.LEGACY;

function rollbackRefused(message, code = 'ROLLBACK_NOT_AVAILABLE') {
  return Object.assign(new Error(message), {
    status: 409, statusCode: 409, code,
    httpBody: { error: message, code },
  });
}

export const MASKED_ROLLBACK_MESSAGE = 'Rollback not available for this version (stored without the encryption key).';

/**
 * The exact file text of a stored version, for rollback. Throws a 409 refusal (nothing written yet) when the
 * version has no usable exact copy: stored masked (no key at the time), the exact copy cannot be read with the
 * key of this server, or a pre-D4 row that holds masked text.
 */
export function exactContentOf(row) {
  if (isLegacy(row)) {
    if (countMasks(row.xml_content) > 0) throw rollbackRefused(MASKED_ROLLBACK_MESSAGE);
    return row.xml_content;
  }
  if (row.content_format === CONTENT_FORMAT.ENCRYPTED && row.xml_content_enc) {
    try {
      return decryptVersionContent(row).plain;
    } catch {
      throw rollbackRefused(
        'Rollback not available for this version: its exact copy cannot be read with the encryption key of this server.',
        'ROLLBACK_KEY_UNAVAILABLE');
    }
  }
  throw rollbackRefused(MASKED_ROLLBACK_MESSAGE);
}

/** The exact text of a version, or null when it has none that can be read. Never throws. */
export function exactContentOrNull(row) {
  try {
    return exactContentOf(row);
  } catch {
    return null;
  }
}

/** The best text to compare two versions: exact when it can be read, else the masked copy. Never throws. */
export function comparableContentOf(row) {
  try {
    return exactContentOf(row);
  } catch {
    return row.xml_content ?? '';
  }
}

export { MASK };
