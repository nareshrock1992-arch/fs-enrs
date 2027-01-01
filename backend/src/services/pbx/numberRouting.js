/**
 * PBX REL-1 — Numbers and "Test a number" (read-only).
 * Brief: FS-ENGINEERING/feature-briefs/pbx-rel1-numbers-test-a-number.md
 *
 * Pure functions: registry rows → list items, the live dialplan inspection → numbers found on the server, and
 * "where does this number go, and why?" as ordered plain-language steps. Nothing here talks to FreeSWITCH or the
 * database; the controller passes in what it read. Output words are the admin's, never XML.
 */
import { evaluateNumber, OWNER } from '../../../platform/configuration/inspector/DialplanInspector.js';

export const KINDS = Object.freeze(['IVR', 'ENS', 'ERS', 'REJOIN', 'OPEN_ACCESS']);

/** What an admin calls each kind of destination. */
export const KIND_LABEL = Object.freeze({
  IVR: 'IVR',
  ENS: 'ENS broadcast',
  ERS: 'ERS response',
  REJOIN: 'ERS rejoin',
  OPEN_ACCESS: 'ERS open access',
  SERVER: 'Found on server',
});

const PLATFORM_OWNERS = new Set([OWNER.ENRS, OWNER.ENRS_LEGACY]);
const OWNER_WORDS = {
  [OWNER.ENRS]: 'FS-ENRS',
  [OWNER.ENRS_LEGACY]: 'FS-ENRS',
  [OWNER.FSCC]: 'FS-CC (contact centre)',
  [OWNER.SAMPLE]: 'the FreeSWITCH sample setup',
  [OWNER.CUSTOMER]: 'someone directly on the server',
};

// ── Input ─────────────────────────────────────────────────────────────────────

/** "+966 11 410-2000" → "+966114102000". Spaces, dashes, dots and brackets are only formatting. */
export function normalizeNumber(v) {
  return String(v ?? '').replace(/[\s\-().]/g, '');
}

/** A dialable number: digits with an optional leading +, and * or #; 1–32 characters. */
export const NUMBER_RE = /^\+?[0-9*#]{1,31}$/;

// ── List ──────────────────────────────────────────────────────────────────────

/** The destination of a registry row: which service, its name, and whether it still exists. */
export function destinationOf(r) {
  const kind = KINDS.includes(r.type) ? r.type : 'IVR';
  const pick = {
    IVR: [r.ivr_flow_id, r.ivr_name],
    ENS: [r.ens_configuration_id, r.ens_name],
    ERS: [r.ers_configuration_id, r.ers_name],
    REJOIN: [r.ers_configuration_id, r.ers_name],
    OPEN_ACCESS: [r.ers_configuration_id, r.ers_name],
  }[kind];
  // An IVR-bound number of another type (older rows) still goes to its IVR first (the generated dialplan entry).
  const [id, name] = r.ivr_flow_id && kind !== 'IVR' && !pick[1] ? [r.ivr_flow_id, r.ivr_name] : pick;
  return { kind, id: id ?? null, name: name ?? null };
}

/** Registry row (emergency_numbers joined to names) → list item. */
export function registryItem(r) {
  const destination = destinationOf(r);
  let status = 'live';
  if (!r.is_active) status = 'inactive';
  else if (!destination.name) status = 'incomplete';
  return {
    id: r.id,
    number: r.number,
    label: r.description || null,
    tenant: r.tenant_id ? { id: r.tenant_id, name: r.tenant_name ?? null } : null,
    destination,
    managedBy: 'platform',
    status,
  };
}

/**
 * "^1222$" → "1222", "^\+966114102999$" → "+966114102999", "^\*98$" → "*98". Anything that is a pattern rather
 * than one number (ranges, groups, missing anchors) → null.
 */
export function literalNumber(expression) {
  const m = /^\^(.*)\$$/.exec(String(expression ?? ''));
  if (!m) return null;
  let out = '';
  const body = m[1];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (/[0-9#]/.test(ch)) { out += ch; continue; }
    if (ch === '\\' && /[+*#]/.test(body[i + 1] ?? '')) { out += body[++i]; continue; }
    return null;
  }
  return NUMBER_RE.test(out) ? out : null;
}

/** Contexts a call can really start in: reachable ones; all of them when reachability could not be worked out. */
function usableContexts(inspection) {
  const all = inspection?.contexts || [];
  const reachable = all.filter((c) => c.reachable);
  return reachable.length ? reachable : all;
}

/**
 * Numbers the server answers through dialplan entries the platform does not own (Super Admin only).
 * @param {object} inspection  DialplanInspector result
 * @param {Set<string>} known  numbers already in the registry (they are listed as platform rows)
 * @returns {{ items: object[], patterns: number }}  patterns = entries matching more than one number (not listed)
 */
export function serverNumbers(inspection, known = new Set()) {
  const items = [];
  const seen = new Set(known);
  let patterns = 0;
  for (const ctx of usableContexts(inspection)) {
    for (const e of ctx.entries || []) {
      if (PLATFORM_OWNERS.has(e.owner)) continue;
      for (const expr of e.numbers || []) {
        const n = literalNumber(expr);
        if (!n) { patterns += 1; continue; }
        if (seen.has(n)) continue;
        seen.add(n);
        items.push({
          id: `server:${ctx.name}:${e.index}:${n}`,
          number: n,
          label: e.name || null,
          tenant: null,
          destination: { kind: 'SERVER', id: null, name: null },
          managedBy: 'server',
          serverOwner: e.owner,
          status: 'read-only',
        });
      }
    }
  }
  return { items, patterns };
}

// ── Completeness ──────────────────────────────────────────────────────────────

// Inspector gaps that matter only for the call-listening safety check (what a script does), not for where a number
// goes: they do not make a routing answer uncertain.
const SAFETY_ONLY = new Set(['script_unverified', 'unsafe_text_unverified']);

/** The inspection's gaps that can change where a number goes. */
export function routingGaps(inspection) {
  return (inspection?.incompleteReasons || []).filter((r) => !SAFETY_ONLY.has(r.code));
}

// ── Evaluation ────────────────────────────────────────────────────────────────

/** True when a plain destination_number condition of the entry certainly does not match (the entry cannot run). */
function destinationFails(e, number) {
  for (const c of e.conditions || []) {
    if (c.field !== 'destination_number' || !c.expression || (c.break && c.break !== 'on-false')) continue;
    let re;
    try { re = new RegExp(c.expression); } catch { continue; }
    if (!re.test(number)) return true;
  }
  return false;
}

/**
 * Where a number goes in one context, in FreeSWITCH's order. Built on evaluateNumber, one entry at a time, so an
 * entry that depends on call data (time of day, caller, variables) is noted as a caveat and the walk goes on as if
 * it did not apply — the answer is then not determinate, and says so.
 * @returns {{ matches: object[], final: object|null, caveats: object[] }}
 */
export function routeInContext(entries, number) {
  const matches = [];
  const caveats = [];
  for (const e of entries || []) {
    if (e.enabled === false || destinationFails(e, number)) continue;
    const r = evaluateNumber([e], number);
    if (!r.determinate) { caveats.push(e); continue; }
    if (!r.matches.length) continue;
    matches.push(e);
    if (String(e.continue) !== 'true') return { matches, final: e, caveats };
  }
  return { matches, final: null, caveats };
}

/** Phones' contexts first (the directory's user_context), then the other reachable ones. */
function orderedContexts(inspection) {
  const list = usableContexts(inspection);
  const phone = (c) => /phone directory/.test(String(c.referencedBy ?? '')) || c.name === 'default';
  return [...list.filter(phone), ...list.filter((c) => !phone(c))];
}

/** First context where the number reaches a final entry; else the first with any match or caveat. */
export function routeNumber(inspection, number) {
  let fallback = null;
  for (const ctx of orderedContexts(inspection)) {
    const r = routeInContext(ctx.entries, number);
    if (r.final) return { context: ctx.name, ...r };
    if (!fallback && (r.matches.length || r.caveats.length)) fallback = { context: ctx.name, ...r };
  }
  return fallback || { context: null, matches: [], final: null, caveats: [] };
}

// ── Plain words ───────────────────────────────────────────────────────────────

const quote = (s) => `“${s}”`;

/** What an entry does with the call, in a few words (no raw dial strings). */
export function describeActions(actions = []) {
  const out = [];
  for (const a of actions) {
    const app = String(a.application || '').toLowerCase();
    const data = String(a.data ?? '').trim();
    let t = null;
    if (app === 'lua') {
      const file = data.split(/\s+/)[0] || '';
      t = /ivr_executor\.lua$/.test(file) ? 'runs the FS-ENRS IVR'
        : /^ens_/.test(file) ? 'runs the FS-ENRS broadcast script'
        : /^ers_/.test(file) ? 'runs the FS-ENRS emergency response script'
        : 'runs a script';
    } else if (app === 'bridge') {
      const gw = /sofia\/gateway\/([^/\s]+)\//.exec(data);
      const user = /^user\/([^@\s,|]+)/.exec(data);
      t = gw ? `sends the call out through trunk ${quote(gw[1])}` : user ? `rings phone ${user[1]}` : 'connects the call to another line';
    } else if (app === 'transfer' || app === 'execute_extension') {
      const dest = data.split(/\s+/).filter((x) => !x.startsWith('-'))[0];
      t = dest && !/\$/.test(dest) ? `passes the call on to ${dest}` : 'passes the call on';
    } else if (app === 'conference') t = 'puts the caller into a conference room';
    else if (app === 'voicemail') t = 'sends the call to voicemail';
    else if (app === 'playback' || app === 'speak') t = 'plays a message';
    else if (app === 'ivr') t = 'plays a voice menu';
    else if (app === 'callcenter') t = 'puts the caller in a contact-centre queue';
    else if (app === 'hangup') t = 'ends the call';
    else if (['socket', 'httapi', 'system', 'bgsystem'].includes(app)) t = 'hands the call to an outside program';
    else if (['answer', 'set', 'export', 'sleep', 'log', 'info', 'pre_answer', 'ring_ready', 'unset', 'hash', 'db'].includes(app)) continue;
    else if (app) t = `runs the ${app} application`;
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= 3) break;
  }
  return out;
}

const join = (parts) => (parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

/** "IVR “Main IVR”" / "ENS broadcast “Fire evacuation”" / "an IVR that no longer exists". */
export function destinationWords(d) {
  if (!d) return 'nothing';
  const label = KIND_LABEL[d.kind] || d.kind;
  return d.name ? `${label} ${quote(d.name)}` : `an ${label} that no longer exists`;
}

/** The IVR flow a generated FS-ENRS entry starts (set enrs_flow_uuid=…), if any. */
function flowUuidOf(entry) {
  for (const a of entry?.actions || []) {
    const m = /^enrs_flow_uuid=([0-9a-f-]{36})$/i.exec(String(a.data ?? '').trim());
    if (String(a.application).toLowerCase() === 'set' && m) return m[1].toLowerCase();
  }
  return null;
}

/**
 * "Where does this number go, and why?"
 * @param {object} p
 * @param {string}  p.number
 * @param {object|null} p.registry   registry item (registryItem) the caller may see, plus { flowUuid, version } for IVRs
 * @param {object|null} p.inspection DialplanInspector result (inspect({ routing: true })), or null
 * @param {string|null} p.inspectorError  why FreeSWITCH could not be checked
 * @param {boolean} p.platform       Super Admin: may see server entries; tenant users see only their own platform rules
 * @returns {{ number, found, determinate, verdict, summary, steps: {text}[], notices: string[] }}
 */
export function explainNumber({ number, registry = null, inspection = null, inspectorError = null, platform = false }) {
  const steps = [];
  const notices = [];
  const step = (text) => steps.push({ text });
  const dest = registry?.destination;

  if (!platform && !registry) {
    return { number, found: false, determinate: true, verdict: 'not_found',
      summary: 'This number is not set up for your organisation.', steps, notices };
  }

  if (registry) {
    const where = registry.tenant?.name && platform ? ` for ${registry.tenant.name}` : '';
    step(`The number is set up on the platform${where}: calls go to ${destinationWords(dest)}.`);
    if (registry.status === 'inactive') notices.push('This number is switched off on the platform, so the platform does not answer it.');
    if (registry.status === 'incomplete') notices.push('The service this number points to no longer exists. Choose a new destination for it.');
  }

  // FreeSWITCH could not be asked: say what the platform has, and that the server was not checked.
  if (!inspection) {
    notices.push(`The phone system could not be checked right now${inspectorError ? ` (${inspectorError})` : ''}. ` +
      'This is what the platform has set up; whether calls really arrive there was not checked.');
    return { number, found: Boolean(registry), determinate: false, verdict: 'unchecked',
      summary: registry ? `Set up for ${destinationWords(dest)}; the phone system was not checked.` : 'The phone system could not be checked.',
      steps, notices };
  }

  const route = routeNumber(inspection, number);
  const final = route.final;
  const visible = (e) => platform || PLATFORM_OWNERS.has(e.owner);
  let verdict;
  let summary;

  // Entries that ran before the final one and let the call continue.
  for (const e of route.matches.filter((m) => m !== final)) {
    if (!visible(e)) { step('A rule on the phone system looks at the call first and lets it continue.'); continue; }
    const does = describeActions(e.actions);
    step(`The rule ${quote(e.name)} looks at the call first${does.length ? ` (${join(does)})` : ''} and lets it continue.`);
  }

  if (!final) {
    if (registry) {
      verdict = 'not_routed';
      step('FreeSWITCH has no rule for this number, so calls to it do not reach the platform.');
      summary = `Calls to ${number} do not reach ${destinationWords(dest)}.`;
      notices.push(dest?.kind === 'IVR'
        ? 'Deploy the IVR on the Deployment page to create the rule.'
        : 'No rule on the phone system sends this number to the platform yet.');
    } else {
      verdict = 'not_found';
      summary = 'This number is not set up on the platform, and no rule on the phone system answers it.';
    }
  } else if (PLATFORM_OWNERS.has(final.owner)) {
    const ctxWords = platform && route.context ? ` in its call rules for ${quote(route.context)}` : '';
    step(`FreeSWITCH finds the rule ${quote(final.name)}${ctxWords}; FS-ENRS created it.`);
    const flowUuid = flowUuidOf(final);
    if (registry && dest?.kind === 'IVR' && flowUuid && registry.flowUuid && flowUuid !== String(registry.flowUuid).toLowerCase()) {
      verdict = 'out_of_date';
      step('That rule starts a different IVR than the one this number is set up for.');
      notices.push('Deploy again on the Deployment page so the phone system uses the IVR chosen here.');
      summary = `Calls to ${number} reach an older IVR setup, not ${destinationWords(dest)}.`;
    } else if (registry && dest?.kind === 'IVR' && flowUuid) {
      verdict = 'ok';
      const v = registry.version ? ` (published version ${registry.version})` : '';
      step(`The IVR ${quote(dest.name || 'unnamed')}${v} answers the call.`);
      summary = `Calls to ${number} go to ${destinationWords(dest)}.`;
    } else if (registry) {
      verdict = 'ok';
      const does = describeActions(final.actions);
      step(`The rule ${does.length ? join(does) : 'hands the call to the platform'}, which answers with ${destinationWords(dest)}.`);
      summary = `Calls to ${number} go to ${destinationWords(dest)}.`;
    } else {
      verdict = 'ok';
      const does = describeActions(final.actions);
      if (does.length) step(`The rule ${join(does)}.`);
      summary = `Calls to ${number} are handled by an FS-ENRS rule, but the number is not in the platform's list.`;
    }
  } else if (!platform) {
    verdict = 'shadowed';
    step('Another rule on the phone system answers this number first.');
    summary = `Calls to ${number} do not reach ${destinationWords(dest)}.`;
    notices.push('Ask your platform administrator to check the phone system for this number.');
  } else {
    const who = OWNER_WORDS[final.owner] || OWNER_WORDS[OWNER.CUSTOMER];
    const ctxWords = route.context ? ` in its call rules for ${quote(route.context)}` : '';
    step(`FreeSWITCH finds the rule ${quote(final.name)}${ctxWords}. It was set up by ${who}, not by the platform, and is read-only here.`);
    const does = describeActions(final.actions);
    if (does.length) step(`That rule ${join(does)}.`);
    if (registry) {
      verdict = 'shadowed';
      summary = `Calls to ${number} are answered by a server rule, not by ${destinationWords(dest)}.`;
      notices.push('A rule on the server answers this number before the platform does. Remove or change that rule on the server if the platform should answer.');
    } else {
      verdict = 'server';
      summary = `Calls to ${number} are handled on the server (read-only here).`;
    }
  }

  let determinate = true;
  const caveats = route.caveats; // only entries before the final one (the walk stops there)
  if (caveats.length) {
    determinate = false;
    const names = platform ? `: ${caveats.slice(0, 4).map((c) => quote(c.name)).join(', ')}${caveats.length > 4 ? '…' : ''}` : '';
    notices.push(`Some rules depend on the call itself (time of day, the caller or call settings) and were not evaluated${names}. ` +
      'The path shown is what happens when they do not apply.');
  }
  const gaps = routingGaps(inspection);
  if (gaps.length) {
    determinate = false;
    notices.push(platform
      ? `The check of the phone system was not complete: ${gaps.slice(0, 2).map((r) => r.detail).join(' ')}`
      : 'The check of the phone system was not complete, so the real path may differ.');
  }

  return { number, found: Boolean(registry || final), determinate, verdict, summary, steps, notices };
}
