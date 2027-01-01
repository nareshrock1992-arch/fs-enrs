// Number history (increment 1b): audit entries of one number, in the admin's words. Pure, so every case is testable.

const KIND_WORDS = { IVR: 'IVR', ENS: 'ENS broadcast', ERS: 'ERS response', REJOIN: 'ERS rejoin', OPEN_ACCESS: 'ERS open access' };
const LINK_OF_TYPE = { IVR: 'ivr_flow_id', ENS: 'ens_configuration_id', ERS: 'ers_configuration_id',
  REJOIN: 'ers_configuration_id', OPEN_ACCESS: 'ers_configuration_id' };
const LINKS = ['ivr_flow_id', 'ens_configuration_id', 'ers_configuration_id'];

const quoted = (v) => (v == null || v === '' ? 'none' : `“${v}”`);

/** "IVR “Main menu”" for one side of a change; null when nothing is known. */
function destinationSide(changes, side, fallbackType) {
  const type = changes.type ? changes.type[side] : fallbackType;
  const field = LINK_OF_TYPE[type];
  const link = field && changes[field] ? changes[field][side] : null;
  if (!type && !link) return null;
  const kind = KIND_WORDS[type] || type || 'destination';
  return link?.name ? `${kind} “${link.name}”` : kind;
}

/** What changed, as short phrases ("label “A” → “B”", "calls go to: IVR “X” → ENS broadcast “Y”"). */
export function changePhrases(changes = {}) {
  const out = [];
  if (changes.number) out.push(`number ${changes.number[0]} → ${changes.number[1]}`);
  if (changes.type || LINKS.some((k) => changes[k])) {
    const from = destinationSide(changes, 0, null);
    const to = destinationSide(changes, 1, null);
    out.push(from && to ? `calls go to: ${from} → ${to}` : 'calls go to: changed');
  }
  if (changes.description) out.push(`label ${quoted(changes.description[0])} → ${quoted(changes.description[1])}`);
  if (changes.service_name) out.push(`name ${quoted(changes.service_name[0])} → ${quoted(changes.service_name[1])}`);
  if (changes.is_active) out.push(changes.is_active[1] ? 'switched on' : 'switched off');
  if (changes.organization_id) out.push('organisation changed');
  return out;
}

/** One line per audit entry: { id, at, who, text }. Unknown actions are kept, in neutral words. */
export function historyLines(entries = []) {
  return entries.map((e) => {
    const d = e.details || {};
    const changes = d.changes || {};
    let text;
    switch (e.action) {
      case 'number.added': {
        const to = destinationSide(changes, 1, null);
        text = to ? `Added · calls go to ${to}` : 'Added';
        break;
      }
      case 'number.revived': text = 'Added again (it had been removed)'; break;
      case 'number.changed': text = changePhrases(changes).join(' · ') || 'Changed'; break;
      case 'number.switched_on': text = 'Switched on'; break;
      case 'number.switched_off': text = 'Switched off'; break;
      case 'number.removed': text = 'Removed'; break;
      default: text = 'Changed';
    }
    return { id: e.id, at: e.created_at, who: e.user_email || 'Platform', text };
  });
}
