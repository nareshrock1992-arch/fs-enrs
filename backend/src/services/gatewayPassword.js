/**
 * 0-G2 Stage A — SIP gateway (trunk) passwords: the one place that turns a gateway row into what the XML
 * generator needs, and the gateway file fingerprints (keyed when the key is there).
 * Plan: FS-ENGINEERING/feature-briefs/enrs-0g2-gateway-password-encryption.md §3, §4 row A.
 *
 * Stage A: the plain column `password` is still written and still wins while it is non-empty (old code and a
 * rollback keep working); `password_enc` is written next to it on every save and filled by the start-up
 * reconcile. When the plain value is empty, `password_enc` is decrypted; that throws when it cannot be read,
 * so no gateway file is ever written without its password.
 *
 * Used by every caller that builds gateway XML from the database: deploy (gatewayDeployment.js), inventory
 * (fsServerService.js) and removal (gatewayRemoval.js).
 */

import { createHash } from 'crypto';
import {
  encryptSecret, decryptSecret, keyedChecksum, keyedChecksumCandidates, sameHex, gatewayKeyStatus,
  SecretBoxError, GATEWAY_KEY_MISSING, GATEWAY_KEY_INVALID,
} from './secretBox.js';
import { gatewayBody } from '../utils/gatewayXmlGenerator.js';

export const GATEWAY_PASSWORD_LABEL = 'sip_gateways.password:v1';

// Admin's words (plan §3 "Missing or wrong key").
export const KEY_MISSING_SAVE_MESSAGE =
  'Trunk passwords cannot be saved: the encryption key is missing. Gateways already loaded keep working.';
export const KEY_MISSING_DEPLOY_MESSAGE =
  'Trunk passwords cannot be read: the encryption key is missing. Gateways already loaded keep working.';
export const SECRET_UNREADABLE_DEPLOY_MESSAGE =
  'The trunk password of this gateway cannot be read with the encryption key of this server. ' +
  'Gateways already loaded keep working. Enter the password again and save, then deploy.';

const present = (v) => typeof v === 'string' && v !== '';
const ids = (row) => ({ label: GATEWAY_PASSWORD_LABEL, rowId: row.id, tenantId: row.tenant_id });

/**
 * The gateway's plain password: '' = none. Stage A prefers the plain column; else decrypts password_enc.
 * Throws a SecretBoxError (GATEWAY_KEY_MISSING / GATEWAY_KEY_INVALID / GATEWAY_SECRET_UNREADABLE) when only
 * an encrypted value exists and it cannot be read. Never returns '' for a gateway that has a password.
 */
export function resolveGatewayPassword(row) {
  if (present(row?.password)) return row.password;
  if (present(row?.password_enc)) return decryptSecret(row.password_enc, ids(row)).plain;
  return '';
}

/** Generator input for one gateway row: the row with its plain password resolved (throws as above). */
export function gatewayXmlInput(row) {
  return { ...row, password: resolveGatewayPassword(row) };
}

/** password_enc for a gateway row ({ id, tenant_id }); throws SecretBoxError when there is no key. */
export function encryptGatewayPassword(plain, row) {
  return encryptSecret(plain, ids(row));
}

/** Is a key there to encrypt new passwords? */
export const canEncryptGatewayPasswords = () => gatewayKeyStatus().available;

/** Plain message + HTTP-ish code for a SecretBoxError raised while building XML for a deploy. */
export function deployKeyRefusal(err) {
  if (!(err instanceof SecretBoxError)) return null;
  if (err.code === GATEWAY_KEY_MISSING || err.code === GATEWAY_KEY_INVALID) {
    return { code: GATEWAY_KEY_MISSING, message: KEY_MISSING_DEPLOY_MESSAGE };
  }
  return { code: err.code, message: SECRET_UNREADABLE_DEPLOY_MESSAGE };
}

// ── Fingerprints of a gateway file (deployed_checksum) ────────────────────────────────────────────────────
// A gateway file holds the trunk password, so a plain SHA-256 of it allows offline guessing of a weak password
// from a database dump. Stage A (lead decision, review round 1) still WRITES the plain SHA-256: the plain
// password column is still in the database, so a keyed fingerprint would protect nothing yet, while it would make
// every deployed gateway look changed to older code after a rollback (and after a key rotation without the old
// key) — and a changed-looking gateway is re-registered on its next deploy.
// Comparisons already ACCEPT the plain value and the keyed one under the current or the previous key, so Stage B
// can switch the writer to keyed without any re-registration.

const plainChecksum = (xml) => createHash('sha256').update(gatewayBody(xml)).digest('hex');

/** The fingerprint to store for a gateway file. Stage A: today's plain SHA-256 (= gatewayContentChecksum). */
export function storedGatewayChecksum(xml) {
  // TODO(0-G2 Stage B): once the plain password column is cleared, store keyedGatewayChecksum(xml) here
  // (fall back to plain only without a key), and let the reconcile re-key fingerprints that still describe
  // the saved settings.
  return plainChecksum(xml);
}

/** Keyed fingerprint with the current key (null without a key). Not written in Stage A; for Stage B. */
export function keyedGatewayChecksum(xml) {
  return keyedChecksum(gatewayBody(xml));
}

/** Does a stored fingerprint describe this gateway file? (keyed current / keyed old / plain) */
export function gatewayChecksumMatches(xml, stored) {
  if (!present(stored)) return false;
  const body = gatewayBody(xml);
  // TODO(0-G2 Stage B/C): drop the plain acceptance once every stored fingerprint is keyed.
  return [...keyedChecksumCandidates(body), plainChecksum(xml)].some(sum => sameHex(sum, stored));
}
