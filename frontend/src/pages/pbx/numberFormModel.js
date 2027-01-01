// Number Management increment 1: the add / edit form, as pure functions (tested without a browser).
// Destinations are the kinds the number registry already has. Extensions, external PBX stations and FS-CC queues
// come in later increments (they need generated routing); a SIP trunk is a path, never a destination.

export const DESTINATION_KINDS = [
  { value: 'IVR',         label: 'IVR call flow',             list: 'ivr', link: 'ivr_flow_id' },
  { value: 'ENS',         label: 'ENS broadcast',             list: 'ens', link: 'ens_configuration_id' },
  { value: 'ERS',         label: 'ERS emergency response',    list: 'ers', link: 'ers_configuration_id' },
  { value: 'REJOIN',      label: 'ERS rejoin a call',         list: 'ers', link: 'ers_configuration_id' },
  { value: 'OPEN_ACCESS', label: 'ERS open access',           list: 'ers', link: 'ers_configuration_id' },
];
export const kindOf = (v) => DESTINATION_KINDS.find((k) => k.value === v) || DESTINATION_KINDS[0];

// Same characters the server accepts: it reaches the dialplan, so no pattern characters.
const NUMBER_RE = /^[+0-9*#A-Za-z_-]{1,32}$/;

/** Empty form, or the form for an existing number (a Numbers list item). */
export function initialForm(item = null) {
  if (!item) return { number: '', label: '', kind: 'IVR', destinationId: '', active: true, initialKind: null };
  const kind = item.destination?.kind && DESTINATION_KINDS.some((k) => k.value === item.destination.kind) ? item.destination.kind : 'IVR';
  return {
    number: item.number ?? '',
    label: item.label ?? '',
    kind,
    destinationId: item.destination?.id != null ? String(item.destination.id) : '',
    active: item.status !== 'inactive',
    initialKind: kind,
  };
}

/** The first problem with the form, in the admin's words, or null. */
export function formError(f) {
  const n = String(f.number || '').trim();
  if (!n) return 'Enter the number.';
  if (!NUMBER_RE.test(n)) return 'A number may contain digits, letters, + * # _ and - only (no spaces).';
  if (!f.destinationId) return `Choose the ${kindOf(f.kind).label} that answers this number.`;
  return null;
}

/**
 * API body for /services (create or update). Only the link of the chosen kind is sent. The type is sent only for a new
 * number or when the admin changed "Calls go to" (then the server clears the other links): editing the label or the
 * switch never changes an existing number's type (some ERS numbers are answered by an IVR and keep both links).
 */
export function payloadOf(f) {
  const k = kindOf(f.kind);
  const typeChanged = !f.initialKind || f.kind !== f.initialKind;
  return {
    number: String(f.number).trim(),
    ...(typeChanged ? { type: k.value } : {}),
    [k.link]: Number(f.destinationId),
    description: String(f.label || '').trim() || null,
    is_active: Boolean(f.active),
  };
}

/** Options for the destination list of the chosen kind, from the lists the page loaded. */
export function destinationOptions(kind, lists) {
  const src = lists?.[kindOf(kind).list] || [];
  return src.map((x) => ({ value: String(x.id), label: x.name || `#${x.id}` }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Who may change numbers on this page, and why not. Numbers found only on the server are read-only. */
export function editState({ role, tenantSelected }, item = null) {
  if (!['ADMIN', 'SUPER_ADMIN'].includes(role)) return { can: false, why: 'Only administrators can change numbers.' };
  if (item && item.managedBy === 'server') return { can: false, why: 'Set up directly on the server: change it there.' };
  if (role === 'SUPER_ADMIN' && !tenantSelected) return { can: false, why: 'Choose a tenant at the top of the page first.' };
  return { can: true, why: null };
}

/** Save errors in the admin's words (never the raw server message for unexpected errors). */
export function saveErrorText(e) {
  const s = e?.status;
  if (s === 409) return 'This number is already in use.';
  if (s === 403) return 'That destination belongs to another tenant, or you may not change this number.';
  if (s === 404) return 'This number or its destination no longer exists. Refresh the page.';
  if (s === 400) return 'Some details are not valid. Check the number and the destination.';
  return 'The number could not be saved. Please try again.';
}
