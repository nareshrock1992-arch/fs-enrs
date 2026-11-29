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

/** Split on "|" that is not inside parentheses. */
function topLevelAlternatives(expr) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '\\') { cur += ch + (expr[i + 1] ?? ''); i++; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === '|' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

/**
 * One dial pattern in the words an admin dials (R1 UAT N5): "^\*\*(\d+)$" → "**<digits>", "^88(\d{4})$" → "88XXXX",
 * "^(redial|870)$" → "redial or 870". Anything not recognised keeps its characters minus the regex escapes.
 */
export function dialPattern(expr) {
  return topLevelAlternatives(String(expr ?? '').trim())
    .map((p) => p
      .replace(/^\^/, '').replace(/\$$/, '')
      .replace(/\(?\\d\{(\d+)\}\)?/g, (_, n) => 'X'.repeat(Math.min(Number(n), 12)))
      .replace(/\(?\\d\+\)?/g, '<digits>')
      .replace(/\(?\\d\*\)?/g, '<digits>')
      .replace(/\(?\.\*\)?/g, '<anything>')
      .replace(/\(?\.\+\)?/g, '<anything>')
      .replace(/\\d/g, 'X')
      .replace(/\(([^()\\]+)\)/g, (_, inner) => inner.split('|').join(' or '))
      .replace(/\\(.)/g, '$1'))
    .join(' or ');
}

/** Numbers of an entry in admin form; "—" when the entry has no number condition. */
export function numberLabel(numbers) {
  return (numbers || []).map(dialPattern).join(' · ') || '—';
}

/** Identical reasons (e.g. two entries with the same name) shown once with a count (R1 UAT N3). */
export function groupReasons(reasons) {
  const out = [];
  for (const r of reasons || []) {
    const hit = out.find((x) => x.detail === r.detail);
    if (hit) hit.count += 1; else out.push({ detail: r.detail, code: r.code, count: 1 });
  }
  return out;
}

const ATTENTION_ORDER = { unsafe: 0, 'unsafe-script': 1, indirect: 2, unverified: 3, unreachable: 4 };

/**
 * Real findings first, background noise folded away (R1 UAT N4):
 * - attention: unsafe, unsafe scripts, indirect routes, hidden unsafe text (unverified WITH applications), and
 *   unsafe entries in contexts nothing reaches;
 * - background: routes only known during the call, scripts that could not be checked, information.
 */
export function splitFindings(findings) {
  const attention = [];
  const background = [];
  for (const f of findings || []) {
    const hiddenUnsafe = f.severity === 'unverified' && (f.applications || []).length > 0;
    if (f.severity in ATTENTION_ORDER && (f.severity !== 'unverified' || hiddenUnsafe)) attention.push(f);
    else background.push(f);
  }
  attention.sort((a, b) => ATTENTION_ORDER[a.severity] - ATTENTION_ORDER[b.severity]);
  return { attention, background };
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
