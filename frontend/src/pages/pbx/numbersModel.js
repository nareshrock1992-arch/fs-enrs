// PBX REL-1 — Telephony & routing → Numbers: pure helpers (unit-tested, no React).
// Brief: FS-ENGINEERING/feature-briefs/pbx-rel1-numbers-test-a-number.md

/** Who sees the page: administrators (the server answers 403 to everyone else). */
export function canSeeNumbers(user) {
  return user?.role === 'SUPER_ADMIN' || user?.role === 'ADMIN';
}

/** What an admin calls each destination kind (same words as the server's explanation). */
export const KIND_LABEL = Object.freeze({
  IVR: 'IVR',
  ENS: 'ENS broadcast',
  ERS: 'ERS response',
  REJOIN: 'ERS rejoin',
  OPEN_ACCESS: 'ERS open access',
  SERVER: 'Found on server',
});

/** The destination filter: everything, or one kind. Server rows only for Super Admin. */
export function destinationFilters(platform) {
  const base = [
    { id: '', label: 'All destinations' },
    { id: 'IVR', label: 'IVR' },
    { id: 'ENS', label: 'ENS broadcasts' },
    { id: 'ERS', label: 'ERS (response, rejoin, open access)' },
  ];
  return platform ? [...base, { id: 'SERVER', label: 'Found on server' }] : base;
}

const ERS_KINDS = new Set(['ERS', 'REJOIN', 'OPEN_ACCESS']);

/** Rows matching the search text (number or label) and the destination filter. */
export function filterNumbers(items, { search = '', kind = '' } = {}) {
  const q = String(search).trim().toLowerCase();
  const digits = q.replace(/[\s\-().]/g, '');
  return (items || []).filter((i) => {
    const k = i.destination?.kind;
    if (kind === 'ERS' ? !ERS_KINDS.has(k) : kind && k !== kind) return false;
    if (!q) return true;
    return (digits && String(i.number).toLowerCase().includes(digits))
      || String(i.label ?? '').toLowerCase().includes(q)
      || String(i.destination?.name ?? '').toLowerCase().includes(q);
  });
}

/** "Calls go to" in plain words. */
export function callsGoTo(item) {
  const d = item?.destination;
  if (!d) return '—';
  if (d.kind === 'SERVER') return 'Found on server — read-only';
  const label = KIND_LABEL[d.kind] || d.kind;
  return d.name ? `${label}: ${d.name}` : `${label}: no longer exists`;
}

export function managedByText(item) {
  return item?.managedBy === 'server' ? 'Found on server' : 'Platform';
}

/** Status pill: word + colour. */
export function statusPill(item) {
  switch (item?.status) {
    case 'live':       return { label: 'Live', variant: 'success' };
    case 'inactive':   return { label: 'Inactive', variant: 'default' };
    case 'incomplete': return { label: 'Needs a destination', variant: 'warning' };
    case 'read-only':  return { label: 'Read-only', variant: 'default' };
    default:           return { label: item?.status || '—', variant: 'default' };
  }
}

/** "Not assigned" for server rows; the tenant name otherwise. */
export function tenantText(item) {
  if (item?.managedBy === 'server') return 'Not assigned';
  return item?.tenant?.name || '—';
}

/** The notice above the table when FreeSWITCH could not be checked or the check was partial (Super Admin). */
export function scanNotice(serverScan) {
  if (!serverScan) return null;
  if (serverScan.unavailable) {
    return {
      tone: 'warning',
      title: 'The phone system could not be checked',
      text: 'FreeSWITCH is not reachable right now, so numbers set up directly on the server are not shown. ' +
        'The numbers the platform manages are listed as usual.',
    };
  }
  if (serverScan.complete === false) {
    return {
      tone: 'info',
      title: 'The check of the phone system was partial',
      text: (serverScan.reasons || []).slice(0, 2).join(' ') || 'Some parts of the server setup could not be read.',
    };
  }
  return null;
}

/** Client-side check before asking the server (the server checks again). */
export function numberInputError(v) {
  const n = String(v ?? '').replace(/[\s\-().]/g, '');
  if (!n) return 'Enter a number to test.';
  if (!/^\+?[0-9*#]{1,31}$/.test(n)) return 'Use digits only, with an optional + at the start, * or #.';
  return null;
}

/** The headline colour and word for a test result. */
export function verdictView(result) {
  switch (result?.verdict) {
    case 'ok':          return { tone: 'success', label: 'Reaches its destination' };
    case 'server':      return { tone: 'info', label: 'Handled on the server' };
    case 'not_found':   return { tone: 'default', label: 'Not set up' };
    case 'not_routed':  return { tone: 'warning', label: 'Calls do not arrive' };
    case 'shadowed':    return { tone: 'warning', label: 'Answered by another rule' };
    case 'out_of_date': return { tone: 'warning', label: 'Needs a new deployment' };
    case 'unchecked':   return { tone: 'warning', label: 'Phone system not checked' };
    case 'inactive':    return { tone: 'default', label: 'Switched off' };
    case 'unlisted':    return { tone: 'warning', label: 'Not in the list' };
    default:            return { tone: 'default', label: 'Result' };
  }
}

/** Plain message for a failed test (rate limit, validation, anything else). */
export function testErrorText(e) {
  if (e?.status === 429) return 'Too many tests in a short time. Wait a moment and try again.';
  if (e?.status === 400) return e?.message || 'That number cannot be tested. Use digits only.';
  if (e?.status === 403) return 'Only administrators can test numbers.';
  return 'The test could not be run right now. Try again in a moment.';
}

/** The line under the table: server rules that answer ranges of numbers, and a cut-off list. */
export function footerText({ serverScan, truncated } = {}) {
  const parts = [];
  const n = Number(serverScan?.patterns) || 0;
  if (n > 0) {
    parts.push(`${n} rule${n === 1 ? '' : 's'} on the server answer${n === 1 ? 's' : ''} a range of numbers (for example all extensions) and ${n === 1 ? 'is' : 'are'} not listed here. Use Test a number to check one.`);
  }
  if (truncated) parts.push('Only the first 2,000 numbers are shown. Use Test a number to check others.');
  return parts.join(' ');
}

export function itemsOf(r) {
  return Array.isArray(r?.items) ? r.items : [];
}
