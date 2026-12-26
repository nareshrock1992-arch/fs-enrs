// D4 — secrets in Config Center (screen side). Pure helpers; tested in __tests__/configSecrets.test.js.
//
// The backend never sends a secret value: it arrives as MASK with `sensitive: true` and `masked: true`
// (D4-c: masked for Super Admin too, no "reveal"). Sending MASK back for a field means "keep the live value";
// the screen never sends an empty string for a hidden field (that would erase the secret).

export const MASK = '••••';
export const MASK_CHANGED = `${MASK} (changed)`;

export const SECRET_HINT =
  'Hidden for security. Leave as is to keep the current value, or type a new one to change it. If you edit the action that holds it, type the full password again.';
export const SECRET_PLACEHOLDER = `${MASK}  hidden`;
export const MASKED_PART_HINT = `${MASK} is a hidden value. It is kept only while this whole action stays unchanged; if you edit the action, type the full password again.`;

export const ROLLBACK_UNAVAILABLE_TIP =
  'This version was saved without the encryption key, so it cannot be restored exactly.';

export const GATEWAYS_SCREEN = '/settings/gateways';

/** A secret field (catalog flag or name rule, decided by the backend). */
export function isSecretEntry(entry) {
  return Boolean(entry?.sensitive || entry?.metadata?.sensitive);
}

/** A secret field that has a value in the file (shown as hidden; never prefilled). */
export function isMaskedEntry(entry) {
  return isSecretEntry(entry) && entry?.masked === true;
}

/** What the secret input shows: only what the admin typed, never the mask or the stored value. */
export function secretInputValue(pendingValue) {
  return typeof pendingValue === 'string' && pendingValue !== MASK ? pendingValue : '';
}

/**
 * What a keystroke in a hidden field means.
 *  - empty input  → 'revert' (no change: the live value stays; never an empty string that erases it)
 *  - anything else → 'set' with the typed value
 * A field without a stored value (masked: false) may still be cleared normally.
 */
export function secretInputChange(entry, typed) {
  if (typed === '' && isMaskedEntry(entry)) return { action: 'revert' };
  return { action: 'set', value: typed };
}

/** The value sent for a hidden field when only its on/off switch changes: MASK = keep the live value. */
export function secretValueForToggle(entry, currentValue) {
  if (!isMaskedEntry(entry)) return currentValue;
  return typeof currentValue === 'string' && currentValue !== '' ? currentValue : MASK;
}

const STATE_WORDS = new Set(['(disabled)', '(unset)']);

/** From / To text of one pending change in the review table. Secret values are never shown. */
export function changeCellText(c, side) {
  const v = side === 'from' ? c?.from : c?.to;
  if (!c?.sensitive) return v;
  if (side === 'from' && (v == null || v === '' || v === '(unset)')) return '—';   // no previous value
  if (STATE_WORDS.has(v)) return v;
  if (side === 'from') return MASK;
  return v === MASK ? MASK : MASK_CHANGED;
}

/** History row: can this version be restored? Old rows without the flag stay restorable (backend decides). */
export function rollbackAvailable(version) {
  return version?.rollback_available !== false;
}

/** The file of a tenant SIP gateway: written only by the Gateways module (D4-d). */
export function isGatewayManaged(providerId, readOnly) {
  return String(providerId ?? '').startsWith('gateway:') && Boolean(readOnly);
}

const CODE_MESSAGES = {
  MASKED_VALUE_NOT_WRITTEN:
    'You changed a setting or action that holds a hidden password, so nothing was changed. Type the full password again in that place, then deploy.',
  GATEWAY_FILE_MANAGED:
    'This gateway is managed on the Gateways screen. Nothing was changed here.',
  GATEWAY_OWNERSHIP_UNKNOWN:
    'Could not check whether this file belongs to a tenant gateway, so nothing was changed. Try again.',
  FS_GROUP_NOT_APPLIED:
    'The file could not be given the FreeSWITCH group, so it was not changed. Ask the server operator to add the FS-ENRS service to that group.',
  ROLLBACK_NOT_AVAILABLE:
    'This version was saved without the encryption key, so it cannot be restored exactly. Nothing was changed.',
  FS_OWNER_NOT_KEPT:
    "The file's owner could not be kept, so the change was not written. FreeSWITCH could lose access to it. " +
    'Ask your administrator to check file permissions.',
  ROLLBACK_KEY_UNAVAILABLE:
    'This version was saved with a different encryption key than this server has, so it cannot be restored. Nothing was changed.',
};

// The code (httpBody.code) is matched first. Older backends sent some refusals as text only (drift included);
// those are still recognised by status + text.
function codeOf(err) {
  const code = err?.data?.code ?? err?.code;
  if (typeof code === 'string' && code) return code;
  const msg = String(err?.message ?? '');
  if (err?.status === 422 && msg.includes(MASK)) return 'MASKED_VALUE_NOT_WRITTEN';
  if (err?.status === 503 && /tenant SIP gateway/i.test(msg)) return 'GATEWAY_OWNERSHIP_UNKNOWN';
  if (err?.status === 409 && /FreeSWITCH group/i.test(msg)) return 'FS_GROUP_NOT_APPLIED';
  if (err?.status === 409 && /changed outside the UI/i.test(msg)) return 'configuration_drift';
  return null;
}

/**
 * A Config Center API error in the admin's words.
 * @returns {{ message: string, code: string|null, isDrift: boolean }}
 */
export function configErrorInfo(err) {
  const code = codeOf(err);
  return {
    code,
    isDrift: code === 'configuration_drift',
    message: CODE_MESSAGES[code] ?? (err?.message || 'Something went wrong. Nothing was changed.'),
  };
}
