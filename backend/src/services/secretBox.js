/**
 * secretBox — encryption of stored secrets (0-G2 Stage A: SIP gateway passwords).
 * Plan: FS-ENGINEERING/feature-briefs/enrs-0g2-gateway-password-encryption.md §3.
 *
 * - Key: a separate file (GATEWAY_KEY_FILE), exactly 64 hex characters = 32 random bytes; anything else is
 *   refused. Never in Git, .env or the database. GATEWAY_KEY_FILE_OLD (optional) = the previous key while a
 *   rotation (`npm run gateway:rekey`) moves every value to the new one.
 * - Key id: first 8 hex of HMAC(key, "key-id") — names the key, reveals nothing about it.
 * - Cipher: AES-256-GCM, random 12-byte IV per value, 16-byte tag.
 *   Stored text: v1:<keyId>:<iv base64>:<tag base64>:<ciphertext base64>
 * - Associated data binds a value to its row and tenant: "<label>|<rowId>|<tenantId>". A value copied to
 *   another row or tenant does not decrypt.
 * - decrypt THROWS a SecretBoxError on any failure (no key, unknown key id, bad format, tampered, other row);
 *   it never returns an empty value, so nothing is ever written without its secret.
 * - Keyed checksum: HMAC-SHA256 with a key derived from the gateway key (HMAC(key, "checksum")), so a stored
 *   fingerprint of a file that holds a password does not allow offline guessing of that password.
 *
 * Never logs or returns a key, a plain value or an error object: only codes and plain messages.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { config } from '../config/index.js';
import { logger } from '../infrastructure/logger.js';

const log = logger.forModule('secret-box');

export const SECRET_FORMAT_VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_HEX = /^[0-9a-fA-F]{64}$/;

export class SecretBoxError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SecretBoxError';
    this.code = code;
  }
}

// Codes (also used by the callers' plain messages and the reconcile counts).
export const GATEWAY_KEY_MISSING = 'GATEWAY_KEY_MISSING';           // no key file configured, or it cannot be read
export const GATEWAY_KEY_INVALID = 'GATEWAY_KEY_INVALID';           // the file is not exactly 64 hex characters
export const GATEWAY_SECRET_UNREADABLE = 'GATEWAY_SECRET_UNREADABLE'; // value cannot be decrypted with any key

const keyIdOf = (key) => createHmac('sha256', key).update('key-id').digest('hex').slice(0, 8);
const checksumKeyOf = (key) => createHmac('sha256', key).update('checksum').digest();

let cache = null;   // { current: {key,id,checksumKey} | null, old: … | null, error: code | null }

/** Read one key file. Returns { key, id, checksumKey } or throws a SecretBoxError (code only, no content). */
export function readKeyFile(filePath, { label = 'GATEWAY_KEY_FILE' } = {}) {
  if (!filePath) throw new SecretBoxError(GATEWAY_KEY_MISSING, `${label} is not set.`);
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new SecretBoxError(GATEWAY_KEY_MISSING, `${label} cannot be read (${err?.code || 'error'}).`);
  }
  const hex = text.trim();
  if (!KEY_HEX.test(hex)) {
    throw new SecretBoxError(GATEWAY_KEY_INVALID,
      `${label} must hold exactly 64 hex characters (32 random bytes, e.g. "openssl rand -hex 32"). The key was not used.`);
  }
  // Group/world readable: a warning, not a refusal (some container setups mount secrets 0444).
  // Windows does not keep POSIX mode bits, so the check is skipped there.
  let openPermissions = false;
  if (process.platform !== 'win32') {
    try {
      const mode = statSync(filePath).mode & 0o077;
      if (mode) {
        openPermissions = true;
        log.warn({ code: 'GATEWAY_KEY_FILE_PERMISSIONS', file: label },
          `${label} can be read by other users of this server. Allow only the backend user (chmod 0400).`);
      }
    } catch { /* read worked above; a stat failure is not worth a refusal */ }
  }
  const key = Buffer.from(hex, 'hex');
  return { key, id: keyIdOf(key), checksumKey: checksumKeyOf(key), openPermissions };
}

function load() {
  if (cache) return cache;
  const files = config.gatewaySecrets || {};
  const next = { current: null, old: null, error: null };
  try {
    next.current = readKeyFile(files.keyFile, { label: 'GATEWAY_KEY_FILE' });
  } catch (err) {
    next.error = err instanceof SecretBoxError ? err.code : GATEWAY_KEY_MISSING;
  }
  if (files.oldKeyFile) {
    try {
      next.old = readKeyFile(files.oldKeyFile, { label: 'GATEWAY_KEY_FILE_OLD' });
      if (next.current && next.old.id === next.current.id) next.old = null;   // the same key twice
    } catch (err) {
      log.warn({ code: err?.code || GATEWAY_KEY_MISSING }, 'GATEWAY_KEY_FILE_OLD was not used');
    }
  }
  cache = next;
  return cache;
}

/**
 * Key health for the Super Admin diagnostics (plan §3): yes/no answers only — never the key, its id or its path.
 * configured = GATEWAY_KEY_FILE set · readable = the file could be read · valid = exactly 64 hex ·
 * permissions_too_open = others than the backend user can read it · old_key_present = GATEWAY_KEY_FILE_OLD loaded.
 */
export function gatewayKeyHealth() {
  const c = load();
  const configured = Boolean(config.gatewaySecrets?.keyFile);
  return {
    configured,
    readable: configured && c.error !== GATEWAY_KEY_MISSING,
    valid: Boolean(c.current),
    permissions_too_open: Boolean(c.current?.openPermissions),
    old_key_present: Boolean(c.old),
  };
}

/** Forget the loaded keys (tests; a future "reload key" action). */
export function resetSecretBoxCache() { cache = null; }

/** Is a current key loaded? { available, keyId, oldKeyId, code } — never the key itself. */
export function gatewayKeyStatus() {
  const c = load();
  return {
    available: Boolean(c.current),
    keyId: c.current?.id ?? null,
    oldKeyId: c.old?.id ?? null,
    code: c.current ? null : (c.error || GATEWAY_KEY_MISSING),
  };
}
export const gatewayKeyAvailable = () => gatewayKeyStatus().available;

function requireCurrent() {
  const c = load();
  if (!c.current) {
    throw new SecretBoxError(c.error === GATEWAY_KEY_INVALID ? GATEWAY_KEY_INVALID : GATEWAY_KEY_MISSING,
      'The encryption key is missing.');
  }
  return c.current;
}

const aadOf = (label, rowId, tenantId) =>
  Buffer.from(`${label}|${rowId == null ? '' : String(rowId)}|${tenantId == null ? '' : String(tenantId)}`, 'utf8');

/** Encrypt a non-empty plain value for one row. Throws SecretBoxError when there is no key. */
export function encryptSecret(plain, { label, rowId, tenantId }) {
  if (typeof plain !== 'string' || plain === '') {
    throw new SecretBoxError('SECRET_EMPTY', 'Nothing to encrypt.');
  }
  const k = requireCurrent();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', k.key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aadOf(label, rowId, tenantId));
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [SECRET_FORMAT_VERSION, k.id, iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
}

/** Which key id a stored value names, or null when it is not in the v1 format. */
export function secretKeyId(stored) {
  const parts = typeof stored === 'string' ? stored.split(':') : [];
  return parts.length === 5 && parts[0] === SECRET_FORMAT_VERSION && /^[0-9a-f]{8}$/.test(parts[1]) ? parts[1] : null;
}

/**
 * Decrypt a stored value for one row. Throws SecretBoxError on ANY failure; never returns ''.
 * Returns { plain, keyId, current } (current = encrypted under the current key).
 */
export function decryptSecret(stored, { label, rowId, tenantId }) {
  const c = load();
  if (!c.current && !c.old) {
    throw new SecretBoxError(c.error === GATEWAY_KEY_INVALID ? GATEWAY_KEY_INVALID : GATEWAY_KEY_MISSING,
      'The encryption key is missing.');
  }
  const unreadable = () => new SecretBoxError(GATEWAY_SECRET_UNREADABLE, 'A stored secret cannot be read with the key of this server.');
  const id = secretKeyId(stored);
  if (!id) throw unreadable();
  const k = [c.current, c.old].find(x => x && x.id === id);
  if (!k) throw unreadable();
  const [, , ivB64, tagB64, ctB64] = stored.split(':');
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const ct = Buffer.from(ctB64, 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || ct.length === 0) throw unreadable();
  let plain;
  try {
    const decipher = createDecipheriv('aes-256-gcm', k.key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aadOf(label, rowId, tenantId));
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    throw unreadable();   // wrong key, tampered value, or a value of another row/tenant
  }
  if (plain === '') throw unreadable();
  return { plain, keyId: k.id, current: Boolean(c.current && k.id === c.current.id) };
}

/**
 * Keyed fingerprint (hex, 64 chars) of a text, with the current key; null when there is no key (the caller
 * keeps its unkeyed fingerprint then).
 */
export function keyedChecksum(text) {
  const c = load();
  if (!c.current) return null;
  return createHmac('sha256', c.current.checksumKey).update(text).digest('hex');
}

/** Keyed fingerprints of a text under every loaded key (current first, then the old one). */
export function keyedChecksumCandidates(text) {
  const c = load();
  return [c.current, c.old].filter(Boolean).map(k => createHmac('sha256', k.checksumKey).update(text).digest('hex'));
}

/** Constant-time comparison of two hex fingerprints. */
export function sameHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
