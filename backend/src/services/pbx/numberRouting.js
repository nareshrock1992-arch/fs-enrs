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
  // The deployment generates the IVR rule for any number bound to an IVR, whatever its type: it goes to that IVR.
  if (r.ivr_flow_id && r.ivr_name) return { kind: 'IVR', id: r.ivr_flow_id, name: r.ivr_name };
  const kind = KINDS.includes(r.type) ? r.type : 'IVR';
  const [id, name] = {
    IVR: [r.ivr_flow_id, r.ivr_name],
    ENS: [r.ens_configuration_id, r.ens_name],
    ERS: [r.ers_configuration_id, r.ers_name],
    REJOIN: [r.ers_configuration_id, r.ers_name],
    OPEN_ACCESS: [r.ers_configuration_id, r.ers_name],
  }[kind];
  // No name = the configuration is gone or belongs to another tenant: its id is not shown either.
  return { kind, id: name ? id ?? null : null, name: name ?? null };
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
//
// FreeSWITCH's XML dialplan, as far as it can be worked out without a call: entries in order, conditions AND-ed
// (break="on-false"), first matching entry wins unless it continues. Anything that depends on the call (time, caller,
// variables), anti-actions, other break modes and regular expressions that FreeSWITCH (PCRE) and JavaScript read
// differently make the answer "not determinate"; the walk then goes on as if that entry did not apply, and says so.

// Applications that only set or log things: a continuing entry that runs nothing else cannot change where a call goes.
const HARMLESS_APPS = new Set(['set', 'export', 'unset', 'log', 'info', 'hash', 'db', 'set_global', 'sleep', 'answer',
  'pre_answer', 'ring_ready', 'event', 'set_zombie_exec', 'sched_hangup', 'multiset', 'push', 'set_user', 'set_profile_var']);
// FreeSWITCH's stock loop guard ("unloop") only acts on a call that is already looping back into itself.
const LOOP_GUARD_FIELDS = new Set(['${unroll_loops}', '${sip_looped_call}']);
// Written the same in PCRE and JavaScript but meaning something else (or nothing) in JavaScript.
const PCRE_ONLY = /\\[AZzG]|\[\[:|\$\{|^\/.*\/[a-z]*$|\(\?[imsx]/;
const TRANSFER_APPS = new Set(['transfer', 'execute_extension']);
const MAX_HOPS = 5;

const appOf = (a) => String(a?.application || '').toLowerCase();
const isHarmlessApp = (a) => HARMLESS_APPS.has(appOf(a));

/** The entry can change nothing for this call: a continuing set/log entry, or the stock loop guard. */
function harmlessEntry(e) {
  const nonDest = (e.conditions || []).filter((c) => c.field !== 'destination_number');
  if (nonDest.length && nonDest.every((c) => LOOP_GUARD_FIELDS.has(c.field))) return true;
  return String(e.continue) === 'true' && [...(e.actions || []), ...(e.antiActions || [])].every(isHarmlessApp);
}

/** True when a plain destination_number condition of the entry certainly does not match (the entry cannot run). */
function destinationFails(e, number) {
  for (const c of e.conditions || []) {
    if (c.field !== 'destination_number' || !c.expression || PCRE_ONLY.test(c.expression)) continue;
    let re;
    try { re = new RegExp(c.expression); } catch { continue; }
    if (!re.test(number)) return true;
  }
  return false;
}

/**
 * A rule that could not be evaluated but would take the call instead of the rule found after it: its number
 * condition matches, it does not let the call continue, and it does something with the call. Example: the stock
 * "enum" rule (condition ${module_exists(mod_enum)}) before "acknowledge_call" — on a server with mod_enum loaded
 * the call goes to the ENUM lookup, not to the later rule.
 */
export function mayTakeCallFirst(e, number) {
  const transfers = (e.actions || []).some((a) => TRANSFER_APPS.has(appOf(a)));
  if ((String(e.continue) === 'true' && !transfers) || !(e.actions || []).some((a) => !isHarmlessApp(a))) return false;
  const dest = (e.conditions || []).filter((c) => c.field === 'destination_number');
  return dest.length > 0 && !destinationFails(e, number);
}

/** Why this entry cannot be evaluated statically (null = it can). */
function unevaluable(e) {
  const conds = e.conditions || [];
  if (conds.some((c) => c.expression && PCRE_ONLY.test(c.expression))) return 'pcre';
  if (conds.some((c) => c.antiActions > 0)) return 'anti-actions';
  if (conds.some((c) => c.break && c.break !== 'on-false')) return 'break';
  return null;
}

/** First static transfer (transfer / execute_extension) of an entry: { dest, context, dynamic }. */
function transferOf(e, context) {
  const a = (e.actions || []).find((x) => TRANSFER_APPS.has(appOf(x)));
  if (!a) return null;
  const t = String(a.data ?? '').trim().split(/\s+/).filter((x) => x && !x.startsWith('-'));
  const dialplan = t[1] ?? 'XML';
  const ctx = t[2] ?? context;
  return { app: appOf(a), dest: t[0] ?? '', context: ctx, dynamic: /\$/.test(`${t[0] ?? ''} ${ctx}`) || !t[0] || !/^xml$/i.test(dialplan) };
}

/** Actions that handle the call (anything but set/log-style ones). */
const handlesCall = (e) => (e.actions || []).some((a) => !isHarmlessApp(a));

/**
 * Where a number goes in one context, in FreeSWITCH's order.
 * @returns {{ matches: object[], final: object|null, caveats: object[], early: object[] }}
 *   early = continuing entries that already handle the call (bridge, script…) before the final one
 */
export function routeInContext(entries, number) {
  const matches = [];
  const caveats = [];
  const early = [];
  for (const e of entries || []) {
    if (e.enabled === false) continue;
    const odd = unevaluable(e);
    if (!odd && destinationFails(e, number)) continue;
    if (odd) { if (!harmlessEntry(e)) caveats.push(e); continue; }
    const r = evaluateNumber([e], number);
    if (!r.determinate) { if (!harmlessEntry(e)) caveats.push(e); continue; }
    if (!r.matches.length) continue;
    matches.push(e);
    const transfer = (e.actions || []).some((a) => TRANSFER_APPS.has(appOf(a)));
    if (String(e.continue) === 'true' && !transfer) { if (handlesCall(e)) early.push(e); continue; }
    if (!(e.actions || []).length) continue;            // a match without actions does not stop the search
    return { matches, final: e, caveats, early };
  }
  return { matches, final: null, caveats, early };
}

/** Contexts a call really starts in: from phones (directory user_context) and from SIP profiles (trunks). */
export function startContexts(inspection) {
  const all = inspection?.contexts || [];
  const referenced = all.filter((c) => c.referencedBy);
  if (!referenced.length) {
    const phone = all.find((c) => c.name === 'default') || all[0] || null;
    return { phone, outside: null, known: false };
  }
  const phones = referenced.filter((c) => /phone directory/.test(c.referencedBy));
  const trunks = referenced.filter((c) => /SIP profile/.test(c.referencedBy) && !phones.includes(c));
  const phone = phones.find((c) => c.name === 'default') || phones[0] || null;
  const outside = trunks[0] || null;
  return { phone: phone || outside, outside: phone ? outside : null, known: true };
}

/**
 * The route of a number from one starting context, following static transfers (at most MAX_HOPS).
 * @returns {{ hops: {context, matches, final, caveats, early}[], terminal: object|null, context: string|null,
 *             unfollowed: null|{dest, context} }}
 */
export function followRoute(inspection, startName, number) {
  const byName = new Map((inspection?.contexts || []).map((c) => [c.name, c]));
  const hops = [];
  let ctxName = startName;
  let num = number;
  for (let i = 0; i <= MAX_HOPS && ctxName; i++) {
    const ctx = byName.get(ctxName);
    if (!ctx) return { hops, terminal: null, context: ctxName, unfollowed: { dest: num, context: ctxName } };
    const r = routeInContext(ctx.entries, num);
    hops.push({ context: ctxName, ...r });
    if (!r.final) return { hops, terminal: null, context: ctxName, unfollowed: null };
    const t = platformHandoff(r.final) ? null : transferOf(r.final, ctxName);
    if (!t) return { hops, terminal: r.final, context: ctxName, unfollowed: null };
    // execute_extension comes back and runs the rest of the rule, so its path is not followed.
    if (t.app !== 'transfer' || t.dynamic || !byName.has(t.context) || i === MAX_HOPS) {
      return { hops, terminal: r.final, context: ctxName, unfollowed: { dest: t.dest, context: t.context } };
    }
    ctxName = t.context;
    num = t.dest;
  }
  return { hops, terminal: null, context: ctxName, unfollowed: null };
}

/** Back-compat helper (tests): the route from the phones' context. */
export function routeNumber(inspection, number) {
  const start = startContexts(inspection).phone;
  const r = followRoute(inspection, start?.name ?? null, number);
  const last = r.hops.at(-1) || { matches: [], caveats: [] };
  return { context: r.context, matches: last.matches, final: r.terminal, caveats: r.hops.flatMap((h) => h.caveats) };
}

// ── Plain words ───────────────────────────────────────────────────────────────

const quote = (s) => `“${s}”`;
const baseName = (f) => String(f ?? '').split(/[\\/]/).pop();

/** Which FS-ENRS service a rule hands the call to through its own scripts: 'IVR' | 'ERS' | 'ENS' | null. */
export function platformHandoff(entry) {
  for (const a of entry?.actions || []) {
    if (appOf(a) !== 'lua') continue;
    const file = baseName(String(a.data ?? '').trim().split(/\s+/)[0]);
    if (file === 'ivr_executor.lua') return 'IVR';
    if (/^ers_[\w-]*\.lua$/i.test(file)) return 'ERS';
    if (/^ens_[\w-]*\.lua$/i.test(file)) return 'ENS';
  }
  return null;
}
const SERVICE_OF_KIND = { IVR: 'IVR', ENS: 'ENS', ERS: 'ERS', REJOIN: 'ERS', OPEN_ACCESS: 'ERS' };

/** What an entry does with the call, in a few words (no raw dial strings). */
export function describeActions(actions = []) {
  const out = [];
  for (const a of actions) {
    const app = appOf(a);
    const data = String(a.data ?? '').trim();
    let t = null;
    if (app === 'lua') {
      const file = baseName(data.split(/\s+/)[0] || '');
      t = file === 'ivr_executor.lua' ? 'runs the FS-ENRS IVR'
        : /^ens_/i.test(file) ? 'runs the FS-ENRS broadcast script'
        : /^ers_/i.test(file) ? 'runs the FS-ENRS emergency response script'
        : 'runs a script';
    } else if (app === 'bridge') {
      const gw = /sofia\/gateway\/([^/\s]+)\//.exec(data);
      const user = /^(?:\{[^}]*\})?user\/([^@\s,|]+)/.exec(data);
      t = /loopback\//.test(data) ? 'passes the call back into the dialplan'
        : gw ? `sends the call out through trunk ${quote(gw[1])}`
        : user ? (/\$/.test(user[1]) ? 'rings the dialled phone' : `rings phone ${user[1]}`)
        : 'connects the call to another line';
    } else if (TRANSFER_APPS.has(app)) {
      const parts = data.split(/\s+/).filter((x) => !x.startsWith('-'));
      const dest = parts[0];
      t = /^enum$/i.test(parts[1] || '') ? 'hands the call to an ENUM number lookup (the call ends if nothing is found)'
        : dest && !/\$/.test(dest) ? `passes the call on to ${dest}` : 'passes the call on';
    } else if (app === 'conference') t = 'puts the caller into a conference room';
    else if (app === 'voicemail') t = 'sends the call to voicemail';
    else if (app === 'playback' || app === 'speak') t = 'plays a message';
    else if (app === 'ivr') t = 'plays a voice menu';
    else if (app === 'callcenter') t = 'puts the caller in a contact-centre queue';
    else if (app === 'hangup') t = 'ends the call';
    else if (app === 'deflect' || app === 'redirect') t = 'sends the call back to the caller\'s system';
    else if (['socket', 'httapi', 'system', 'bgsystem'].includes(app)) t = 'hands the call to an outside program';
    else if (HARMLESS_APPS.has(app)) continue;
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
    if (appOf(a) === 'set' && m) return m[1].toLowerCase();
  }
  return null;
}

/** A rule FS-ENRS manages or that hands the call to an FS-ENRS script. */
const isPlatformRule = (e) => Boolean(e) && (PLATFORM_OWNERS.has(e.owner) || Boolean(platformHandoff(e)));

/** One line for the route from outside lines (trunks). */
function outsideLine(route, platform, registry) {
  const ctx = platform && route.start ? ` (${quote(route.start)})` : '';
  const t = route.terminal;
  if (!t) return `From outside lines${ctx}: no rule answers this number, so outside callers cannot reach it${route.unfollowed ? ' as far as could be checked' : ''}.`;
  if (isPlatformRule(t)) {
    const svc = platformHandoff(t);
    const passed = route.hops.length > 1 ? 'is passed on and ' : '';
    return `From outside lines${ctx}: the call ${passed}reaches ${platform ? `the rule ${quote(t.name)}, which ` : 'a rule that '}${svc ? `hands it to FS-ENRS${registry && SERVICE_OF_KIND[registry.destination?.kind] === svc ? '' : ` (${svc})`}` : 'belongs to FS-ENRS'}.`;
  }
  return platform
    ? `From outside lines${ctx}: the rule ${quote(t.name)} answers the call (${describeActions(t.actions).join(', ') || 'set up on the server'}).`
    : 'From outside lines: another rule on the phone system answers the call.';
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
  const kindService = SERVICE_OF_KIND[dest?.kind] ?? null;

  if (!platform && !registry) {
    return { number, found: false, determinate: true, verdict: 'not_found',
      summary: 'This number is not set up for your organisation.', steps, notices };
  }

  if (registry) {
    const where = registry.tenant?.name && platform ? ` for ${registry.tenant.name}` : '';
    step(`The number is set up on the platform${where}: calls go to ${destinationWords(dest)}.`);
    if (registry.status === 'incomplete') notices.push('The service this number points to no longer exists. Choose a new destination for it.');
  }

  // FreeSWITCH could not be asked: say what the platform has, and that the server was not checked.
  if (!inspection) {
    if (registry?.status === 'inactive') notices.push('This number is switched off on the platform.');
    notices.push(`The phone system could not be checked right now${inspectorError ? ` (${inspectorError})` : ''}. ` +
      'This is what the platform has set up; whether calls really arrive there was not checked.');
    return { number, found: Boolean(registry), determinate: false, verdict: 'unchecked',
      summary: registry ? `Set up for ${destinationWords(dest)}; the phone system was not checked.` : 'The phone system could not be checked.',
      steps, notices };
  }

  const starts = startContexts(inspection);
  const route = { start: starts.phone?.name ?? null, ...followRoute(inspection, starts.phone?.name ?? null, number) };
  const ownRule = (e) => Boolean(e) && e.name === `enrs_ivr_${number}` && platformHandoff(e) === 'IVR';
  // An active IVR number with no FS-ENRS rule anywhere yet (added or changed, not deployed): when another rule answers
  // it, the step left is still the deploy, which only then creates the rule.
  // Only claimed when the server check was complete (an incomplete read could miss an existing rule) and the IVR still
  // exists (a deploy cannot help a number whose IVR is gone).
  const notDeployed = !['inactive', 'incomplete'].includes(registry?.status) && dest?.kind === 'IVR' && Boolean(dest.name) &&
    routingGaps(inspection).length === 0 &&
    !(inspection.contexts || []).some((c) => (c.entries || []).some(ownRule));
  const DEPLOY_NOTE = 'The IVR for this number is not deployed yet: deploy it on the Deployment page so the phone system ' +
    'gets a rule for it. If another rule still answers first after that, ask your platform administrator.';
  const visible = (e) => platform || ownRule(e);
  let determinate = starts.known;
  let verdict;
  let summary;
  const fromPhones = starts.outside ? ' from phones on this server' : '';

  // Each hop: continuing rules first, then the rule that passes the call on.
  route.hops.forEach((h, i) => {
    const ctxWords = platform ? ` in its call rules for ${quote(h.context)}` : '';
    for (const e of h.matches.filter((m) => m !== h.final)) {
      if (!visible(e)) { step('A rule on the phone system looks at the call first and lets it continue.'); continue; }
      const does = describeActions(e.actions);
      step(`The rule ${quote(e.name)} looks at the call first${does.length ? ` (${join(does)})` : ''} and lets it continue.`);
    }
    if (h.early.length) {
      determinate = false;
      notices.push(platform
        ? `The rule${h.early.length > 1 ? 's' : ''} ${h.early.map((e) => quote(e.name)).join(', ')} may already handle the call and then let it continue; what happens after that depends on the call.`
        : 'A rule on the phone system may already handle the call before the rule below; what happens then depends on the call.');
    }
    if (h.final && i < route.hops.length - 1) {
      const next = route.hops[i + 1];
      step(visible(h.final)
        ? `FreeSWITCH finds the rule ${quote(h.final.name)}${ctxWords}; it passes the call on${platform ? ` to ${quote(next.context)}` : ''}.`
        : 'A rule on the phone system passes the call on to another set of rules.');
    }
  });

  const t = route.terminal;
  const tCtx = platform && route.context ? ` in its call rules for ${quote(route.context)}` : '';

  // A rule that could not be checked here and may take the call before the rule found below.
  const first = (route.hops.at(-1)?.caveats || []).find((c) => mayTakeCallFirst(c, number)) || null;
  if (first) {
    determinate = false;
    // Tenant admins never learn what a server rule does (only an FS-ENRS hand-off is described to them).
    const does = describeActions(platform ? first.actions
      : (first.actions || []).filter((a) => platformHandoff({ actions: [a] })));
    step(`${platform ? `The rule ${quote(first.name)}` : 'A rule on the phone system'} may take the call first, depending on ` +
      `${platform ? 'a setting of the server or the call that cannot be checked here' : 'the server or the call'}` +
      `${does.length ? `: it ${join(does)}` : ''}.${t ? ' Only when it does not apply:' : ' If it does not apply:'}`);
  }

  if (!t) {
    if (registry) {
      verdict = registry.status === 'inactive' ? 'inactive' : 'not_routed';
      step(fromPhones
        ? `FreeSWITCH has no rule for this number${fromPhones}, so those calls do not reach the platform.`
        : 'FreeSWITCH has no rule for this number, so calls to it do not reach the platform.');
      summary = `Calls to ${number}${fromPhones} do not reach ${destinationWords(dest)}.`;
      if (registry.status === 'inactive') notices.push('This number is switched off on the platform, and the phone system has no rule for it.');
      else notices.push(dest?.kind === 'IVR'
        ? 'Deploy the IVR on the Deployment page to create the rule.'
        : `The phone system needs a rule that hands this number to the FS-ENRS ${kindService === 'ENS' ? 'broadcast' : 'emergency response'} script. Ask your platform administrator.`);
    } else if (starts.outside && followRoute(inspection, starts.outside.name, number).terminal) {
      // Not listed and not answered from phones, but outside lines do reach a rule (shown in the outside step).
      verdict = 'server';
      summary = `${number} is not set up on the platform. Calls from phones on this server are not answered; calls from outside lines are handled on the server (see below).`;
    } else {
      verdict = 'not_found';
      summary = 'This number is not set up on the platform, and no rule on the phone system answers it.';
    }
  } else if (isPlatformRule(t)) {
    const svc = platformHandoff(t);
    const generatedByUs = PLATFORM_OWNERS.has(t.owner);
    const staleIvrRule = !generatedByUs && /^enrs_ivr_/.test(t.name) && svc === 'IVR';
    const who = generatedByUs || staleIvrRule ? 'FS-ENRS created it' : 'it was set up on the server and hands the call to FS-ENRS';
    // Tenant admins see the name only of rules FS-ENRS itself created (enrs_ivr_<their number>).
    step(platform || ownRule(t)
      ? `FreeSWITCH finds the rule ${quote(t.name)}${tCtx}; ${who}.`
      : `FreeSWITCH finds a rule that hands the call to FS-ENRS${svc ? ` (${svc === 'IVR' ? 'the IVR' : svc})` : ''}.`);
    const flowUuid = flowUuidOf(t);
    if (registry?.status === 'inactive') {
      verdict = 'inactive';
      summary = `${number} is switched off on the platform, but the phone system still sends its calls to FS-ENRS.`;
      notices.push(svc === 'IVR'
        ? 'Deploy again on the Deployment page so the phone system stops answering this number.'
        : 'Callers will reach FS-ENRS, which finds no active service for this number.');
    } else if (registry && svc && kindService && svc !== kindService) {
      verdict = 'out_of_date';
      step(`That rule starts the FS-ENRS ${svc === 'IVR' ? 'IVR' : svc} service, but this number is set up for ${destinationWords(dest)}.`);
      notices.push(svc === 'IVR' ? 'Deploy again on the Deployment page so the phone system uses the setup chosen here.'
        : 'Ask your platform administrator to check which rule should answer this number.');
      summary = `Calls to ${number}${fromPhones} reach a different FS-ENRS service than ${destinationWords(dest)}.`;
    } else if (registry && dest?.kind === 'IVR' && flowUuid && registry.flowUuid && flowUuid !== String(registry.flowUuid).toLowerCase()) {
      verdict = 'out_of_date';
      step('That rule starts a different IVR than the one this number is set up for.');
      notices.push('Deploy again on the Deployment page so the phone system uses the IVR chosen here.');
      summary = `Calls to ${number}${fromPhones} reach an older IVR setup, not ${destinationWords(dest)}.`;
    } else if (registry && dest?.kind === 'IVR' && flowUuid) {
      verdict = 'ok';
      const v = registry.version ? ` (published version ${registry.version})` : '';
      step(`The IVR ${quote(dest.name || 'unnamed')}${v} answers the call.`);
      summary = `Calls to ${number}${fromPhones} go to ${destinationWords(dest)}.`;
    } else if (registry) {
      verdict = 'ok';
      // Tenant admins: only the FS-ENRS script hand-off, never other actions (trunks, numbers) of a server rule.
      const does = describeActions(platform ? t.actions : (t.actions || []).filter((a) => appOf(a) === 'lua'));
      step(`The rule ${does.length ? join(does) : 'hands the call to the platform'}, which answers with ${destinationWords(dest)}.`);
      summary = `Calls to ${number}${fromPhones} go to ${destinationWords(dest)}.`;
    } else {
      verdict = 'unlisted';
      const does = describeActions(t.actions);
      if (does.length) step(`The rule ${join(does)}.`);
      summary = `Calls to ${number} reach FS-ENRS, but the number is not in the platform's list, so FS-ENRS has nothing to answer with.`;
    }
  } else if (!platform) {
    verdict = 'shadowed';
    step('Another rule on the phone system answers this number first.');
    summary = `Calls to ${number}${fromPhones} do not reach ${destinationWords(dest)}.`;
    if (registry?.status === 'inactive') notices.push('This number is switched off on the platform; another rule on the phone system still answers it.');
    else notices.push(notDeployed ? DEPLOY_NOTE : 'Ask your platform administrator to check the phone system for this number.');
  } else {
    const who = OWNER_WORDS[t.owner] || OWNER_WORDS[OWNER.CUSTOMER];
    step(`FreeSWITCH finds the rule ${quote(t.name)}${tCtx}. It was set up by ${who}, not by the platform, and is read-only here.`);
    const does = describeActions(t.actions);
    if (does.length) step(`That rule ${join(does)}.`);
    if (registry) {
      verdict = 'shadowed';
      summary = `Calls to ${number}${fromPhones} are answered by a server rule, not by ${destinationWords(dest)}.`;
      if (notDeployed) notices.push(DEPLOY_NOTE);
      notices.push(registry.status === 'inactive'
        ? 'This number is switched off on the platform; a rule set up on the server still answers it.'
        : 'A rule set up on the server answers this number before the platform does. If the platform should answer, check that rule with whoever manages the server.');
    } else {
      verdict = 'server';
      summary = `Calls to ${number}${fromPhones} are handled on the server (read-only here).`;
    }
  }

  // A transfer that could not be followed: the end of the path is not known.
  if (route.unfollowed) {
    determinate = false;
    const where = platform && route.unfollowed.dest && !/\$/.test(route.unfollowed.dest) ? ` to ${route.unfollowed.dest}` : '';
    notices.push(`The call is passed on${where}${platform && route.unfollowed.context ? ` in ${quote(route.unfollowed.context)}` : ''}; where it goes from there was not checked.`);
  }

  // Outside lines start in another context (usually "public"): say where their calls go too.
  if (starts.outside) {
    const out = { start: starts.outside.name, ...followRoute(inspection, starts.outside.name, number) };
    step(outsideLine(out, platform, registry));
    if (out.unfollowed || out.hops.some((h) => h.caveats.length || h.early.length)) {
      determinate = false;
      notices.push('For outside lines, some rules depend on the call or pass it on further, so the outside path was not fully checked.');
    }
  }
  if (!starts.known) {
    notices.push('The phone system did not say where its calls start, so the usual rules for phones were checked.');
  }

  const caveats = route.hops.flatMap((h) => h.caveats);
  if (!t && caveats.some((c) => platformHandoff(c))) {
    notices.push('A rule that hands calls to FS-ENRS depends on the call (time of day, the caller or call settings), so calls may still reach FS-ENRS.');
  }
  if (caveats.length) {
    determinate = false;
    const names = platform ? `: ${caveats.slice(0, 4).map((c) => quote(c.name)).join(', ')}${caveats.length > 4 ? '…' : ''}` : '';
    notices.push(`Some rules depend on the call itself (time of day, the caller or call settings) or cannot be read exactly here, and were not evaluated${names}. ` +
      'The path shown is what happens when they do not apply.');
  }
  const gaps = routingGaps(inspection);
  if (gaps.length) {
    determinate = false;
    notices.push(platform
      ? `The check of the phone system was not complete: ${gaps.slice(0, 2).map((r) => r.detail).join(' ')}`
      : 'The check of the phone system was not complete, so the real path may differ.');
  }

  // "Handled on the server" stays true when the rule that may come first is a server rule too; anything else is hedged.
  if (first && summary && (verdict !== 'server' || platformHandoff(first))) {
    summary = `${summary.replace(/\.$/, '')}, unless a rule that cannot be checked here takes the call first.`;
  }

  return { number, found: Boolean(registry || t), determinate, verdict, summary, steps, notices };
}
