// R1 T3 — plain-language view of a dialplan inspection result (pure; tested).

export const OWNER_LABELS = {
  customer: 'Customer',
  sample: 'FreeSWITCH sample',
  enrs: 'FS-ENRS',
  'enrs-legacy': 'FS-ENRS (legacy, unmarked)',
  fscc: 'FS-CC',
};

const CLASS_LABELS = { call_listening: 'call listening', call_takeover: 'call takeover' };

/**
 * Overall status line. Never says "no unsafe entries" unless the inspection is complete.
 * @returns {{ tone: 'ok'|'warn'|'bad', title: string, detail: string }}
 */
export function inspectionStatus(r) {
  if (!r) return { tone: 'warn', title: 'Not inspected yet', detail: 'Run an inspection to see who owns each dialplan entry.' };
  const unsafe = r.summary?.unsafe ?? 0;
  if (!r.complete) {
    return {
      tone: 'bad',
      title: 'Inspection incomplete',
      detail: `Some routing could not be verified (${(r.incompleteReasons || []).length} reason(s)). `
        + (unsafe ? `${unsafe} unsafe entr${unsafe === 1 ? 'y was' : 'ies were'} found in the part that could be checked.`
          : 'No result can be given for the parts that were not verified.'),
    };
  }
  if (unsafe) {
    return { tone: 'bad', title: `${unsafe} unsafe entr${unsafe === 1 ? 'y' : 'ies'} reachable`, detail: 'Call listening or takeover codes can be dialled. Remediation comes in a later phase (R3).' };
  }
  return { tone: 'ok', title: 'No unsafe entries reachable', detail: 'Inspection complete.' };
}

/** "FreeSWITCH sample · call listening (eavesdrop)" */
export function findingLabel(f) {
  const owner = OWNER_LABELS[f.owner] || f.owner;
  if (f.severity === 'indirect') return `${owner} · leads to unsafe entry "${f.via?.entry}" (${f.via?.context})`;
  if (f.severity === 'unverified') {
    return f.script ? `${owner} · script not verifiable (${f.script})` : `${owner} · not verifiable: ${f.detail || 'route known only during the call'}`;
  }
  if (f.severity === 'info') return `${owner} · ${f.detail || 'information'}`;
  const classes = (f.classes || []).map((c) => CLASS_LABELS[c] || c).join(', ');
  const apps = (f.applications || []).join(', ');
  // "Unreachable" only means no SIP profile, phone or transfer leads there; originate, Verto or Skinny may (I7).
  const where = f.severity === 'unreachable' ? ' — not reached from SIP phones or trunks (other entry points not checked)' : '';
  return `${owner} · ${classes || 'unsafe'} (${apps})${where}`;
}

/** "^779$" → "779"; keeps complex patterns readable. */
export function numberLabel(numbers) {
  return (numbers || []).map((n) => String(n).replace(/^\^/, '').replace(/\$$/, '')).join(' | ') || '—';
}

export function ownerCounts(r) {
  return Object.entries(r?.summary?.byOwner || {}).map(([k, v]) => ({ owner: OWNER_LABELS[k] || k, count: v }));
}

// R1 T5: who owns a view-only dialplan file, in the admin's words (Config Center banner).
const VIEW_ONLY_OWNER = {
  customer: 'customer file',
  sample: 'FreeSWITCH sample file',
  'enrs-legacy': 'FS-ENRS legacy file (not yet marked)',
  fscc: 'FS-CC file',
  enrs: 'FS-ENRS file (changed by hand)',
};
export function viewOnlyOwner(ownership) {
  return VIEW_ONLY_OWNER[ownership?.owner] || 'not managed by FS-ENRS';
}
