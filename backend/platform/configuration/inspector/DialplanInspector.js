/**
 * DialplanInspector — READ-ONLY inspection of FreeSWITCH's live (effective) dialplan (R1 T3).
 *
 * Reads, never writes:
 *   - FreeSWITCH: only the commands in ALLOWED (all read-only). Any other command throws before it is sent.
 *   - Files: only script files referenced by reachable entries, read to look for unsafe applications (mode L).
 * Nothing is cached or logged except the inspection result, which contains no secrets (the directory XML is used
 * in memory only to collect `user_context` values and is discarded).
 *
 * Completeness (R1 review §10.2): the result is `complete=false` with reasons whenever anything that could run an
 * unsafe application cannot be verified. It is never reported as successful in that case.
 */
import path from 'path';
import { parse as parseDialplan } from '../parsers/DialplanParser.js';
import { classifyEntry, OWNER } from '../ownership/ownership.js';
import { securityClassOf, isScriptApplication, isExternalControlApplication } from '../catalogs/dialplanCatalog.js';

// The words FreeSWITCH applications for call listening/takeover use; matched case-insensitively (QA INSP-2).
const UNSAFE_WORD = /\b(eavesdrop|intercept|three_way)\b/gi;
const unsafeWords = (text) => [...new Set([...String(text ?? '').matchAll(UNSAFE_WORD)].map((m) => m[1].toLowerCase()))];

export const SAFE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

// Dynamic XML/dialplan bindings FS-ENRS does not own (checkpoint I8). mod_lua's xml-handler is read from lua.conf.
export const BINDING_MODULES = ['mod_xml_curl', 'mod_xml_ldap', 'mod_xml_scgi', 'mod_xml_radius'];
const LUA_CONF_CMD = 'xml_locate configuration configuration name lua.conf';
const IVR_CONF_CMD = 'xml_locate configuration configuration name ivr.conf';
const ALLOWED_EXACT = new Set(['xml_locate dialplan', 'xml_locate directory', 'sofia xmlstatus', LUA_CONF_CMD, IVR_CONF_CMD,
  ...BINDING_MODULES.map((m) => `module_exists ${m}`)]);
const ALLOWED_PROFILE = /^sofia xmlstatus profile [A-Za-z0-9_.-]{1,64}$/;

/** Throws unless the command is on the read-only allow-list. */
export function assertAllowedCommand(cmd) {
  if (ALLOWED_EXACT.has(cmd) || ALLOWED_PROFILE.test(cmd)) return cmd;
  throw Object.assign(new Error(`Inspector: command not allowed: ${String(cmd).slice(0, 60)}`), { code: 'INSPECTOR_COMMAND_DENIED' });
}

const decode = (s) => String(s ?? '').replace(/&(lt|gt|quot|apos|amp);/g, (m, e) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[e]));
const tagValues = (xml, tag) => [...String(xml).matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))].map((m) => decode(m[1]).trim());

/** <context name="x">…</context> blocks of an xml_locate dialplan section, in order. */
export function splitContexts(sectionXml) {
  const out = [];
  for (const m of String(sectionXml).matchAll(/<context\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/context>/g)) {
    out.push({ name: decode(m[1]), xml: `<include><context name="${m[1]}">${m[2]}</context></include>` });
  }
  return out;
}

/**
 * A dialplan type other than XML (e.g. "inline") runs applications named in the destination itself (QA INSP-4).
 * "enum" is accepted: mod_enum only produces bridge routes (stock default.xml: `transfer $1 enum`).
 */
const nonXmlDialplan = (dp) => Boolean(dp) && !['XML', 'ENUM'].includes(String(dp).toUpperCase());

/**
 * "dest [dialplan] [context]" → { dest, context|null, dynamicContext, dialplan, nonXml }
 * (static parse; flags like -bleg skipped).
 */
export function parseTransferTarget(data, currentContext) {
  const tokens = String(data ?? '').trim().split(/\s+/).filter((t) => t && !t.startsWith('-'));
  const context = tokens[2] ?? currentContext;
  const dialplan = tokens[1] ?? null;
  return { dest: tokens[0] ?? '', context, dynamicContext: /\$\{/.test(context ?? ''), dialplan, nonXml: nonXmlDialplan(dialplan) };
}

/** "loopback/<dest>[/<context>[/<dialplan>]]" legs of a bridge dial string → transfer-like targets (checkpoint I6). */
export function loopbackTargets(data, currentContext) {
  const out = [];
  for (const m of String(data ?? '').matchAll(/loopback\/([^,|\s\]]+)/g)) {
    const [dest = '', context, dialplan] = m[1].split('/');
    const ctx = context || currentContext;
    out.push({ dest, context: ctx, dynamicContext: /\$\{/.test(ctx ?? ''), dialplan: dialplan ?? null, nonXml: nonXmlDialplan(dialplan) });
  }
  return out;
}

/**
 * Key bindings that jump into the dialplan: bind_meta_app / bind_digit_action data with
 * "execute_extension::<dest> <dialplan> <context>" or "transfer::…" (QA INSP-7, the cheap part).
 */
export function bindingTargets(data, currentContext) {
  const out = [];
  for (const m of String(data ?? '').matchAll(/\b(?:execute_extension|transfer)::([^,]+)/gi)) {
    out.push(parseTransferTarget(m[1], currentContext));
  }
  return out;
}

/**
 * Raw <extension> blocks of one context with comments removed, in document order: { name, unsafe[] } where
 * unsafe[] lists eavesdrop/intercept/three_way found in ANY application or data attribute — including nested
 * conditions the parser does not keep, other applications' data (bind_meta_app, execute_on_*, set, dial strings)
 * and inline dialplans (QA INSP-1/3/4/6). Extension names and conditions are not scanned.
 */
export function rawExtensionScan(contextXml) {
  const xml = String(contextXml ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  for (const m of xml.matchAll(/<extension\b([^>]*)>([\s\S]*?)<\/extension>/g)) {
    const name = decode((/\bname="([^"]*)"/.exec(m[1]) || [])[1] ?? '');
    const attrs = [...m[2].matchAll(/\b(?:application|data)="([^"]*)"/g)].map((a) => decode(a[1])).join('\n');
    out.push({ name, unsafe: unsafeWords(attrs) });
  }
  return out;
}

/** A destination FreeSWITCH only knows at call time (${var} or a $1 regex capture). */
const isDynamicDest = (d) => /\$/.test(String(d ?? ''));

/** FreeSWITCH reports many failures as a normal reply ("-ERR …", "-USAGE …"): treat them as failures (I2). */
export function assertReply(cmd, reply) {
  const t = String(reply ?? '').trim();
  if (/^-(ERR|USAGE)\b/i.test(t)) {
    throw Object.assign(new Error(`FreeSWITCH answered "${t.slice(0, 80)}" to ${cmd}`), { code: 'INSPECTOR_FS_ERROR' });
  }
  return t;
}

function actionsOf(ext) {
  return (ext.conditions || []).flatMap((c) => [...(c.actions || []), ...(c.antiActions || [])]);
}

/**
 * First-match evaluation of a destination number in one context (static, call-free).
 * Only destination_number conditions can be evaluated; anything else makes the answer undetermined.
 * @returns {{ determinate: boolean, matches: object[] }}  matches in execution order (continue="true" keeps going)
 */
export function evaluateNumber(entries, number) {
  const matches = [];
  for (const e of entries) {
    if (e.enabled === false) continue;
    let all = true;
    for (const c of e.conditions || []) {
      if (c.field !== 'destination_number' || !c.expression) return { determinate: false, matches, stoppedAt: e.name };
      let re;
      try { re = new RegExp(c.expression); } catch { return { determinate: false, matches, stoppedAt: e.name }; }
      if (!re.test(String(number))) { all = false; break; }
    }
    if (!all) continue;
    matches.push(e);
    if (String(e.continue) !== 'true') return { determinate: true, matches };
  }
  return { determinate: true, matches };
}

/**
 * PBX REL-1: the parts of a parsed entry needed to evaluate a number (no parser ids). Anti-actions are kept: a failed
 * condition that has them runs them, and the search stops there unless the entry continues.
 */
function routingView(ext) {
  const conds = ext.conditions || [];
  const act = (a) => ({ application: String(a.application ?? ''), data: a.data ?? '' });
  return {
    conditions: conds.map((c) => ({ field: c.field ?? null, expression: c.expression ?? null, break: c.break ?? null,
      antiActions: (c.antiActions || []).length,
      ...(Object.keys(c.attrs || {}).length ? { attrs: { ...c.attrs } } : {}) })),
    actions: conds.flatMap((c) => (c.actions || []).map(act)),
    antiActions: conds.flatMap((c) => (c.antiActions || []).map(act)),
  };
}

export class DialplanInspector {
  #command;
  #readFile;
  #scriptDir;
  #loadGeneratedNames;
  #now;
  #scriptsLocal;
  #ivrConf = undefined; // ivr.conf reply, read once per inspection when an IVR app is reachable

  /**
   * @param {object} deps
   * @param {(cmd:string) => Promise<string>} deps.command   ESL api command (read-only commands only are passed)
   * @param {(p:string) => Promise<string>} [deps.readFile]  read a script file (mode L); omit = scripts unverified
   * @param {string} [deps.scriptDir]
   * @param {() => Promise<Set<string>>} [deps.loadGeneratedNames]  enrs_* names FS-ENRS generated
   * @param {boolean} [deps.scriptsLocal=false]  true only when FreeSWITCH runs on this host, so a script missing
   *        here is really missing there. Otherwise a missing script cannot be verified (checkpoint I1).
   */
  constructor({ command, readFile = null, scriptDir = null, loadGeneratedNames = async () => new Set(), now = () => new Date(), scriptsLocal = false }) {
    this.#command = command;
    this.#readFile = readFile;
    this.#scriptDir = scriptDir;
    this.#scriptsLocal = Boolean(scriptsLocal);
    this.#loadGeneratedNames = loadGeneratedNames;
    this.#now = now;
  }

  async #run(cmd) {
    return assertReply(cmd, await this.#command(assertAllowedCommand(cmd)));
  }

  /**
   * @param {object} [opts]
   * @param {boolean} [opts.routing=false]  PBX REL-1: also return each entry's conditions (field, expression, break,
   *        time attributes) and actions, so callers can evaluate where a number goes (evaluateNumber). Action data is
   *        raw dialplan text: callers mask it (maskDeep) before it leaves the server.
   */
  async inspect({ routing = false } = {}) {
    const reasons = [];
    const add = (code, detail) => reasons.push({ code, detail });

    // 1. Effective dialplan
    let section = '';
    try {
      section = await this.#run('xml_locate dialplan');
    } catch (err) {
      add('esl_unavailable', `FreeSWITCH could not be asked: ${err.message}`);
    }
    const blocks = splitContexts(section);
    if (!section || blocks.length === 0) {
      if (!reasons.length) add('no_dialplan', 'FreeSWITCH returned no dialplan contexts (empty or unreadable response).');
      return this.#result({ reasons, contexts: [], findings: [], routing });
    }

    // 2. Profiles: dialplan types and contexts
    const referenced = new Map(); // context -> source
    try {
      const list = await this.#run('sofia xmlstatus');
      const names = [...new Set([...list.matchAll(/<profile>\s*<name>([^<]+)<\/name>\s*<type>profile<\/type>/g)].map((m) => decode(m[1]).trim()))];
      if (!names.length) add('no_profiles', 'FreeSWITCH reported no SIP profiles: the entry points of the dialplan are unknown.');
      for (const p of names) {
        if (!SAFE_NAME.test(p)) { add('profile_unverified', `SIP profile name not inspectable: ${p.slice(0, 40)}`); continue; }
        const info = await this.#run(`sofia xmlstatus profile ${p}`);
        for (const dp of tagValues(info, 'dialplan')) {
          const types = dp.split(',').map((t) => t.trim()).filter(Boolean);
          const nonXml = types.filter((t) => t.toUpperCase() !== 'XML');
          if (nonXml.length) add('non_xml_dialplan', `SIP profile "${p}" also routes with ${nonXml.join(', ')} (not visible in the XML dialplan).`);
        }
        for (const c of tagValues(info, 'context')) if (c) referenced.set(c, `SIP profile "${p}"`);
      }
    } catch (err) {
      add('profiles_unavailable', `SIP profiles could not be read: ${err.message}`);
    }

    // 3. Directory user_context values (in memory only; raw XML discarded)
    try {
      let dir = await this.#run('xml_locate directory');
      if (!/<(document|section)\b/.test(dir)) throw new Error('no directory XML in the reply');
      for (const m of dir.matchAll(/name="user_context"\s+value="([^"]+)"/g)) referenced.set(decode(m[1]), 'phone directory (user_context)');
      dir = null;
    } catch (err) {
      add('directory_unavailable', `Phone directory contexts could not be read: ${err.message}`);
    }

    // 4. Dynamic dialplan modules we do not own
    for (const mod of BINDING_MODULES) {
      try {
        const answer = (await this.#run(`module_exists ${mod}`)).trim();
        if (answer === 'true') add('xml_binding_active', `${mod} is loaded: live routing may differ from the static dialplan.`);
        else if (answer !== 'false') throw new Error(`unexpected answer "${answer.slice(0, 40)}"`);
      } catch (err) {
        add('modules_unavailable', `Whether ${mod} is loaded could not be checked: ${err.message}`);
      }
    }
    try {
      const lua = await this.#run(LUA_CONF_CMD);
      if (/name="xml-handler-script"\s+value="[^"]+"/.test(lua) && /name="xml-handler-bindings"\s+value="[^"]*dialplan/.test(lua)) {
        add('xml_binding_active', 'mod_lua serves the dialplan from a script (xml-handler): live routing may differ from the static dialplan.');
      }
    } catch (err) {
      // lua.conf absent = no mod_lua binding; any other failure means it could not be checked
      if (!/not found|no such|no data|can't find/i.test(err.message)) add('modules_unavailable', `mod_lua dialplan binding could not be checked: ${err.message}`);
    }

    // 5. Parse contexts and analyse entries
    let generatedNames;
    try {
      generatedNames = await this.#loadGeneratedNames();
    } catch (err) {
      generatedNames = new Set();
      add('generated_names_unavailable', `FS-ENRS could not list the entries it generated: ${err.message}`);
    }
    const contexts = [];
    for (const b of blocks) {
      let doc;
      try {
        doc = parseDialplan(b.xml, { contextName: b.name });
      } catch (err) {
        add('parse_failed', `Context "${b.name}" could not be parsed: ${err.message}`);
        continue;
      }
      const entries = doc.nodes.filter((n) => n.type === 'extension' && n.enabled !== false).map((e, i) => {
        const cls = classifyEntry(e, { context: b.name, generatedNames });
        const acts = actionsOf(e);
        return {
          index: i + 1,
          name: e.name,
          numbers: (e.conditions || []).filter((c) => c.field === 'destination_number').map((c) => c.expression),
          owner: cls.owner,
          ownerReason: cls.reason,
          flags: [...cls.flags],
          unsafe: acts.map((a) => ({ application: a.application, ...securityClassOf(a.application) })).filter((x) => x.class),
          // Scripts, external control (socket, httapi, …), IVR menus and application names chosen at run time
          // all hide what the call does; each is checked or reported as unverified (QA INSP-5/6).
          scripts: acts.filter((a) => isScriptApplication(a.application) || isExternalControlApplication(a.application)
              || String(a.application).toLowerCase() === 'ivr' || /\$/.test(String(a.application)))
            .map((a) => ({ application: String(a.application), data: a.data || '' })),
          transfers: [
            ...acts.filter((a) => ['transfer', 'execute_extension'].includes(String(a.application).toLowerCase()))
              .map((a) => parseTransferTarget(a.data, b.name)),
            ...acts.filter((a) => String(a.application).toLowerCase() === 'bridge').flatMap((a) => loopbackTargets(a.data, b.name)),
            ...acts.filter((a) => /^bind_(meta_app|digit_action)$/i.test(String(a.application))).flatMap((a) => bindingTargets(a.data, b.name)),
          ],
          _raw: e,
        };
      });
      // QA INSP-1/3/4/6: match each parsed entry to its raw block (by name, in order) to see unsafe words the
      // parsed model cannot place (nested conditions, data of other applications, inline dialplans).
      const raw = rawExtensionScan(b.xml);
      const used = new Set();
      for (const e of entries) {
        const i = raw.findIndex((r, k) => !used.has(k) && r.name === e.name);
        if (i >= 0) { used.add(i); e.rawUnsafe = raw[i].unsafe; }
      }
      contexts.push({ name: b.name, entries, reachable: false, referencedBy: referenced.get(b.name) || null });
    }

    // 6. Reachability: profile/user contexts, then transfer targets (static contexts only)
    const byName = new Map(contexts.map((c) => [c.name, c]));
    const queue = [...referenced.keys()];
    if (!referenced.size && !reasons.some((r) => r.code === 'no_profiles' || r.code.endsWith('_unavailable'))) {
      add('no_entry_contexts', 'No SIP profile or phone uses any dialplan context: the entry points of the dialplan are unknown.');
    }
    for (const ref of referenced.keys()) {
      if (!byName.has(ref)) add('context_missing', `Context "${ref}" is used by ${referenced.get(ref)} but is not in the dialplan.`);
    }
    const seen = new Set();
    while (queue.length) {
      const name = queue.shift();
      if (seen.has(name)) continue;
      seen.add(name);
      const ctx = byName.get(name);
      if (!ctx) continue;
      ctx.reachable = true;
      for (const e of ctx.entries) {
        for (const t of e.transfers) {
          if (t.dynamicContext) { add('dynamic_context', `Entry "${e.name}" in "${name}" transfers to a context chosen at runtime (${t.context}).`); continue; }
          if (t.nonXml) { add('non_xml_transfer', `Entry "${e.name}" in "${name}" sends the call to a "${t.dialplan}" dialplan, which is not visible in the XML dialplan.`); continue; }
          if (!byName.has(t.context)) { add('context_missing', `Entry "${e.name}" in "${name}" transfers to context "${t.context}", which is not in the dialplan.`); continue; }
          if (!seen.has(t.context)) queue.push(t.context);
        }
      }
    }

    // 7. Scripts run by reachable entries
    for (const ctx of contexts.filter((c) => c.reachable)) {
      for (const e of ctx.entries) {
        for (const s of e.scripts) await this.#checkScript(ctx, e, s, add);
      }
    }

    // 8. Indirect unsafe: a reachable transfer/execute_extension that lands first on an unsafe entry
    for (const ctx of contexts.filter((c) => c.reachable)) {
      for (const e of ctx.entries) {
        for (const t of e.transfers) {
          const target = byName.get(t.context);
          if (!target || t.dynamicContext || t.nonXml) continue;
          // Unsafe entries themselves are always reported directly; what cannot be resolved here is only the
          // indirect link, so it is listed as "unverified" (checkpoint I4/I5) rather than hidden.
          if (!t.dest || isDynamicDest(t.dest)) {
            (e.routeFindings ||= []).push({ severity: 'unverified', detail: `destination "${t.dest || '(none)'}" in "${t.context}" is only known during the call` });
            continue;
          }
          const ev = evaluateNumber(target.entries.map((x) => x._raw), t.dest);
          const hit = ev.matches.map((m) => target.entries.find((x) => x._raw === m)).find((x) => x?.unsafe.length);
          if (hit && hit !== e) e.indirect = { context: t.context, entry: hit.name, number: t.dest };
          else if (!ev.determinate) {
            (e.routeFindings ||= []).push({ severity: 'unverified', detail: `where "${t.dest}" lands in "${t.context}" depends on call data (stopped at "${ev.stoppedAt}")` });
          }
        }
      }
    }

    // 9. Unsafe words the parsed model did not explain (QA INSP-1/3/4/6): never let them read as "safe".
    for (const ctx of contexts) {
      for (const e of ctx.entries) {
        const explained = new Set([
          ...e.unsafe.map((u) => String(u.application).toLowerCase()),
          ...(e.scriptFindings || []).flatMap((s) => s.applications || []),
        ]);
        const hidden = (e.rawUnsafe || []).filter((w) => !explained.has(w));
        if (!hidden.length) continue;
        (e.hiddenFindings ||= []).push({
          severity: ctx.reachable ? 'unverified' : 'unreachable',
          applications: hidden,
          detail: `mentions ${hidden.join(', ')} in a form the inspector cannot evaluate (nested condition, inside another application's data, or an inline dialplan)`,
        });
        if (ctx.reachable) add('unsafe_text_unverified', `Entry "${e.name}" in "${ctx.name}" mentions ${hidden.join(', ')} in a form that cannot be evaluated.`);
      }
    }

    const findings = [];
    for (const ctx of contexts) {
      for (const e of ctx.entries) {
        for (const h of e.hiddenFindings || []) findings.push({ context: ctx.name, index: e.index, name: e.name, owner: e.owner, ...h });
        if (e.unsafe.length) {
          findings.push({
            severity: ctx.reachable ? 'unsafe' : 'unreachable',
            context: ctx.name, index: e.index, name: e.name, numbers: e.numbers, owner: e.owner,
            applications: e.unsafe.map((u) => u.application), classes: [...new Set(e.unsafe.map((u) => u.class))],
          });
        }
        if (e.indirect && ctx.reachable) {
          findings.push({ severity: 'indirect', context: ctx.name, index: e.index, name: e.name, owner: e.owner, via: e.indirect });
        }
        for (const s of e.scriptFindings || []) findings.push({ context: ctx.name, index: e.index, name: e.name, owner: e.owner, ...s });
        if (ctx.reachable) {
          for (const r of e.routeFindings || []) findings.push({ context: ctx.name, index: e.index, name: e.name, owner: e.owner, ...r });
        }
      }
    }
    return this.#result({ reasons, contexts, findings, routing });
  }

  async #checkScript(ctx, e, s, add) {
    (e.scriptFindings ||= []);
    const app = String(s.application).toLowerCase();
    if (/\$/.test(app)) {
      add('script_unverified', `Entry "${e.name}" in "${ctx.name}" runs an application chosen at runtime (${s.application}).`);
      e.scriptFindings.push({ severity: 'unverified', script: `application ${s.application}` });
      return;
    }
    if (isExternalControlApplication(app)) {
      add('script_unverified', `Entry "${e.name}" in "${ctx.name}" hands the call to ${app === 'system' || app === 'bgsystem' ? 'a system command' : `external control (${app})`}, which cannot be verified.`);
      e.scriptFindings.push({ severity: 'unverified', script: app === 'system' || app === 'bgsystem' ? 'system command' : app });
      return;
    }
    if (app === 'ivr') return this.#checkIvr(ctx, e, s, add);
    // Inline Lua ("~code"): the code is in the dialplan itself; scan it like a script file (QA INSP-6).
    if (app === 'lua' && String(s.data).trim().startsWith('~')) {
      const apps = unsafeWords(String(s.data).trim().slice(1));
      if (apps.length) e.scriptFindings.push({ severity: ctx.reachable ? 'unsafe-script' : 'unreachable', script: 'inline Lua', applications: apps });
      return;
    }
    const file = String(s.data).trim().split(/\s+/)[0] || '';
    if (!file || /\$\{/.test(file)) {
      add('script_unverified', `Entry "${e.name}" in "${ctx.name}" runs a script chosen at runtime.`);
      e.scriptFindings.push({ severity: 'unverified', script: file || '(none)' });
      return;
    }
    if (!this.#readFile || !this.#scriptDir) {
      add('script_unverified', `Entry "${e.name}" in "${ctx.name}" runs ${file}; scripts cannot be read in this mode.`);
      e.scriptFindings.push({ severity: 'unverified', script: file });
      return;
    }
    const full = path.posix.isAbsolute(file) ? file : path.posix.join(this.#scriptDir, file);
    let text;
    try {
      text = await this.#readFile(full);
    } catch (err) {
      // python/perl take module names, not file paths: "not found here" proves nothing (QA INSP-6).
      if (err?.code === 'ENOENT' && this.#scriptsLocal && (app === 'lua' || app === 'javascript')) {
        e.scriptFindings.push({ severity: 'info', script: file, detail: 'script file not found — the entry cannot run it' });
        return;
      }
      if (err?.code === 'ENOENT') {
        add('script_unverified', `Entry "${e.name}" in "${ctx.name}" runs ${file}, which is not on this host; FreeSWITCH runs elsewhere, so it cannot be verified.`);
        e.scriptFindings.push({ severity: 'unverified', script: file });
        return;
      }
      add('script_unverified', `Entry "${e.name}" in "${ctx.name}" runs ${file}, which could not be read (${err?.code || err?.message}).`);
      e.scriptFindings.push({ severity: 'unverified', script: file });
      return;
    }
    const apps = unsafeWords(text);
    if (apps.length) {
      e.scriptFindings.push({ severity: ctx.reachable ? 'unsafe-script' : 'unreachable', script: file, applications: apps });
    }
  }

  /** IVR menus live in ivr.conf; read it once (read-only) and scan it like a script (QA INSP-5). */
  async #checkIvr(ctx, e, s, add) {
    if (this.#ivrConf === undefined) {
      try {
        const reply = await this.#run(IVR_CONF_CMD);
        this.#ivrConf = /<configuration\b/.test(reply) ? reply : null;
      } catch {
        this.#ivrConf = null;
      }
    }
    const menu = String(s.data).trim().split(/\s+/)[0] || '(none)';
    if (this.#ivrConf === null) {
      add('script_unverified', `Entry "${e.name}" in "${ctx.name}" runs IVR menu ${menu}, but the IVR menus (ivr.conf) could not be read.`);
      e.scriptFindings.push({ severity: 'unverified', script: `IVR menu ${menu}` });
      return;
    }
    const apps = unsafeWords([...this.#ivrConf.matchAll(/\b(?:param|digit|entry)\b[^>]*\bparam="([^"]*)"/g)].map((m) => decode(m[1])).join('\n'));
    if (apps.length) e.scriptFindings.push({ severity: ctx.reachable ? 'unsafe-script' : 'unreachable', script: `IVR menus (ivr.conf)`, applications: apps });
  }

  #result({ reasons, contexts, findings, routing = false }) {
    const entries = contexts.flatMap((c) => c.entries);
    const byOwner = {};
    for (const e of entries) byOwner[e.owner] = (byOwner[e.owner] || 0) + 1;
    return {
      complete: reasons.length === 0,
      incompleteReasons: reasons,
      inspectedAt: this.#now().toISOString(),
      summary: {
        contexts: contexts.length,
        reachableContexts: contexts.filter((c) => c.reachable).length,
        entries: entries.length,
        byOwner,
        unsafe: findings.filter((f) => f.severity === 'unsafe' || f.severity === 'unsafe-script').length,
        indirect: findings.filter((f) => f.severity === 'indirect').length,
        unverified: findings.filter((f) => f.severity === 'unverified').length,
      },
      findings,
      contexts: contexts.map((c) => ({
        name: c.name, reachable: c.reachable, referencedBy: c.referencedBy,
        entries: c.entries.map(({ _raw, transfers, scriptFindings, routeFindings, hiddenFindings, rawUnsafe, ...rest }) => (
          routing ? { ...rest, continue: _raw.continue ?? null, ...routingView(_raw) } : rest)),
      })),
    };
  }
}

export { OWNER };
