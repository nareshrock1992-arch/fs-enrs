// ── PBX REL-1 slice 2: Phone system status (read-only) ───────────────────────────────────────────────────────
//
// Brief: FS-ENGINEERING/feature-briefs/pbx-rel1-slice2-phone-system-status.md.
// Pure builders: the controller fetches (FreeSWITCH read commands + SELECTs) and passes the facts in; this module turns
// them into plain-language parts. Every part stands alone: a source that fails makes that part "unavailable" and never
// hides the others.
//
// Visibility (platform = SUPER_ADMIN):
//   platform  FreeSWITCH version / up time / SIP profiles, every tenant's trunks (tenant named), live trunks the
//             platform does not know (server-only), rules on the server the platform does not manage, deploy messages.
//   tenant    "Calling: working / not reachable", own trunks (name, kind, state), own IVR deploys, whether the shared
//             IVR file is applied. Never: addresses, proxies, realms, file paths, FreeSWITCH version, profile names,
//             other tenants' rows, server rules, deploy messages.
// External PBXs (Avaya, Cisco, SBCs) connect as trunks (sip_gateways.type); a trunk that does not register (NOREG, usual
// for IP-authenticated PBX/SBC peers) is never a problem. It counts as connected only when FreeSWITCH checks it with a
// keep-alive (OPTIONS ping): with the ping off FreeSWITCH always says "UP", which proves nothing (lab 2027-01-01).

/** Read commands this page may send to FreeSWITCH. Any other command throws before it is sent. */
export const STATUS_COMMANDS = Object.freeze(['status', 'sofia xmlstatus', 'sofia xmlstatus gateway']);
export function assertStatusCommand(cmd) {
  if (!STATUS_COMMANDS.includes(cmd)) throw new Error(`Command not allowed on the status page: ${String(cmd).slice(0, 40)}`);
  return cmd;
}

export const TRUNK_KIND_LABEL = Object.freeze({
  avaya: 'Avaya connection', cisco: 'Cisco connection', generic_sip: 'SIP trunk', other: 'SIP connection',
});

const lowerFirst = (s) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s);

// ── Calling (FreeSWITCH) ────────────────────────────────────────────────────────────────────────────────────

/** `status` output → { ready, uptimeSec, version }. Unknown text → nulls. */
export function parseFsStatus(text = '') {
  const t = String(text);
  const up = t.match(/^UP\s+(\d+)\s+years?,\s+(\d+)\s+days?,\s+(\d+)\s+hours?,\s+(\d+)\s+minutes?,\s+(\d+)\s+seconds?/m);
  const uptimeSec = up ? ((+up[1] * 365 + +up[2]) * 86400) + (+up[3] * 3600) + (+up[4] * 60) + +up[5] : null;
  const v = t.match(/FreeSWITCH[^\n]*?\(Version\s+([0-9][0-9A-Za-z.-]*)/);
  return { ready: /\bis ready\b/.test(t), uptimeSec, version: v ? v[1] : null };
}

/** `sofia xmlstatus` → SIP profiles [{ name, running }] (type "profile" only; no addresses are kept). */
export function parseSofiaProfiles(xml = '') {
  const out = [];
  for (const m of String(xml).matchAll(/<profile>([\s\S]*?)<\/profile>/g)) {
    const get = (tag) => (m[1].match(new RegExp(`<${tag}>([^<]*)</${tag}>`)) || [])[1]?.trim() ?? '';
    if (get('type') !== 'profile') continue;
    const name = get('name');
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) continue;
    out.push({ name, running: /^RUNNING/i.test(get('state')) });
  }
  return out;
}

/** @param {{connected:boolean, status?:{ready,uptimeSec,version}|null, profiles?:object[]|null}} f */
export function callingPart(f, platform) {
  const noAnswer = Boolean(f.connected && !f.status);          // socket up, but `status` failed or timed out
  const ok = Boolean(f.connected && f.status?.ready);
  const part = ok
    ? { state: 'ok', text: 'Calling is working.' }
    : noAnswer
      ? { state: 'warn', cause: 'no_answer', text: 'The phone system is connected but did not answer in time, so calls may be affected.' }
      : { state: 'down', text: 'The phone system is not reachable, so calls may not be working.' };
  if (platform) {
    part.version = f.status?.version ?? null;
    part.uptimeSec = f.status?.uptimeSec ?? null;
    if (Array.isArray(f.profiles)) {
      part.profiles = f.profiles;
      const stopped = f.profiles.filter((p) => !p.running).map((p) => p.name);
      if (ok && stopped.length) {
        part.state = 'warn';
        part.cause = 'profiles';
        part.text = `Calling is working, but ${stopped.length === 1 ? 'the SIP profile' : 'the SIP profiles'} ${stopped.join(', ')} ${stopped.length === 1 ? 'is' : 'are'} not running.`;
      }
    }
  }
  return part;
}

// ── Trunks ──────────────────────────────────────────────────────────────────────────────────────────────────

/** One trunk's live state in admin words. `live` is the FreeSWITCH gateway (undefined when it is not running). */
export function trunkState(row, live) {
  // Never applied: a running gateway with the same name is not this trunk (it is set up on the server), so its state
  // is never shown here (tenant admins must not learn the state of server gateways by choosing a name).
  if (!row.last_deployed_at) return { state: 'not_applied', text: 'Not applied to the phone system yet' };
  if (row.deleted) {
    return live
      ? { state: 'removing', text: 'Removed, but still running on the phone system until it is released', problem: true }
      : { state: 'off', text: 'Removed' };
  }
  if (!row.is_active) {
    return live
      ? { state: 'off_running', text: 'Switched off here, but still running on the phone system', problem: true }
      : { state: 'off', text: 'Switched off' };
  }
  if (!live) return { state: 'not_running', text: 'Not running on the phone system', problem: true };
  if (live.status && live.status !== 'UP') return { state: 'down', text: 'Not answering', problem: true };
  const reg = String(live.registration || '');
  if (reg === 'REGED') return { state: 'signed_in', text: 'Signed in' };
  if (reg === 'NOREG' || row.register === false) {
    return live.pingMs == null
      ? { state: 'unchecked', text: 'No sign-in needed · not checked (the keep-alive check is off)' }
      : { state: 'by_address', text: 'Answering keep-alive checks (no sign-in needed)' };
  }
  if (/FAIL|UNREGED|EXPIRED/.test(reg)) return { state: 'not_signed_in', text: 'Not signed in', problem: true };
  return { state: 'connecting', text: 'Signing in…' };
}

/** What the last apply of a trunk did, in admin words. */
export function trunkDeployText(row) {
  // Known limit: an edit saved after the last apply is not detected here. Saving does not record it (deploy_state
  // 'saved' is not written yet, and updated_at also moves for default-trunk switches). The gateway module owns that.
  switch (row.deploy_state) {
    case 'deployed':
    case 'legacy':
      return { state: 'applied', text: row.deploy_state === 'legacy' ? 'Applied (before change tracking)' : 'Applied' };
    case 'saved': return row.last_deployed_at
      ? { state: 'pending', text: 'Changed since it was last applied', problem: true }
      : { state: 'pending', text: 'Saved, not applied yet' };
    case 'failed': return { state: 'failed', text: 'The last apply failed', problem: true };
    case 'refused': return { state: 'failed', text: 'The last apply was refused', problem: true };
    default: return row.last_deployed_at ? { state: 'applied', text: 'Applied' } : { state: 'never', text: 'Never applied' };
  }
}

/**
 * @param {object[]} rows      sip_gateways rows in scope (not deleted)
 * @param {object[]|null} live FreeSWITCH gateways (parseGateways) or null when FreeSWITCH could not be asked
 * @param {Set<string>|null} allNames names of every platform gateway (all tenants, deleted but still held included);
 *                             null when they could not be read (then no server-only list)
 */
export function trunksPart(rows, live, platform, allNames = null) {
  const byName = new Map((live || []).map((g) => [g.name, g]));
  const items = rows.filter((r) => !r.deleted || (live && byName.has(r.name))).map((r) => {
    const runtime = live ? trunkState(r, byName.get(r.name)) : { state: 'unknown', text: 'Not checked' };
    const deploy = trunkDeployText(r);
    const item = {
      name: r.name,
      kind: TRUNK_KIND_LABEL[r.type] || TRUNK_KIND_LABEL.other,
      state: runtime.state, stateText: runtime.text,
      applied: deploy.state, appliedText: deploy.text,
      lastAppliedAt: r.last_deployed_at ?? null,
      problem: Boolean(runtime.problem || deploy.problem),
    };
    if (platform) {
      item.tenant = r.tenant_name ?? null;
      if (deploy.problem && r.deploy_message) item.message = String(r.deploy_message).slice(0, 300);
    }
    return item;
  });
  const last = rows.filter((r) => r.last_deployed_at)
    .sort((a, b) => new Date(b.last_deployed_at) - new Date(a.last_deployed_at))[0];
  const part = {
    available: live !== null,
    up: items.filter((i) => ['signed_in', 'by_address'].includes(i.state)).length,
    total: items.filter((i) => i.state !== 'removing').length,
    problems: items.filter((i) => i.problem).length,
    unchecked: items.filter((i) => i.state === 'unchecked').length,
    items,
    lastApplied: last ? { name: last.name, at: last.last_deployed_at, ...trunkDeployText(last) } : null,
  };
  // Server-only gateways (Super Admin): only when every platform name could be read, otherwise a platform trunk of
  // another tenant would be listed as "set up outside the platform".
  if (platform && live && allNames) {
    part.serverOnly = live.filter((g) => !allNames.has(g.name))
      .map((g) => ({ name: g.name, stateText: trunkState({ is_active: true, register: true, last_deployed_at: 'x' }, g).text }));
  }
  return part;
}

// ── IVR deploys ─────────────────────────────────────────────────────────────────────────────────────────────

const FILE_STATE = {
  deployed: { state: 'applied', text: 'Applied' },
  restored: { state: 'restored', text: 'The last change was undone automatically; the previous version is running', problem: true },
  written_not_loaded: { state: 'pending', text: 'Written but not loaded yet', problem: true },
  refused: { state: 'failed', text: 'The last change was refused', problem: true },
  failed: { state: 'failed', text: 'The last change failed', problem: true },
};

/**
 * @param {object[]} flows per flow in scope: { name, latest_version, deployed_version, deployed_at, deploy_status, deployed_by_name }
 * @param {object|null} file latest fs_managed_files row for module 'ivr' (state, deployed_at, updated_at, message)
 */
export function ivrPart(flows, file, platform) {
  const items = flows.map((f) => {
    const never = !f.deploy_status;
    const failed = f.deploy_status === 'failed' || f.deploy_status === 'partial';
    const hear = f.latest_version != null ? ` · callers hear version ${f.latest_version}` : '';
    const item = {
      id: f.flow_uuid ?? null,
      name: f.name,
      publishedVersion: f.latest_version ?? null,
      lastDeployAt: f.deployed_at ?? null,
      state: failed ? 'failed' : never ? 'pending' : 'applied',
      text: failed ? (f.deploy_status === 'partial' ? 'The last deploy only partly worked' : 'The last deploy failed')
        : never ? 'Published, not deployed yet (its numbers do not reach it)'
          : `Deployed${hear}`,
    };
    if (platform) item.tenant = f.tenant_name ?? null;
    item.problem = item.state !== 'applied';
    if (platform && f.deployed_by_name) item.by = f.deployed_by_name;
    return item;
  });
  const fileState = file ? (FILE_STATE[file.state] || { state: 'unknown', text: 'Unknown' }) : null;
  const sharedFile = fileState ? {
    state: fileState.state, text: fileState.text, problem: Boolean(fileState.problem),
    ...(platform ? { at: file.deployed_at ?? file.updated_at ?? null } : {}),
    ...(platform && fileState.problem && file.message ? { message: String(file.message).slice(0, 300) } : {}),
  } : null;
  const last = items.filter((i) => i.lastDeployAt).sort((a, b) => new Date(b.lastDeployAt) - new Date(a.lastDeployAt))[0] || null;
  return {
    available: true,
    total: items.length,
    pending: items.filter((i) => i.state === 'pending').length,
    failed: items.filter((i) => i.state === 'failed').length,
    items,
    last: last ? { name: last.name, at: last.lastDeployAt, state: last.state, text: last.text } : null,
    sharedFile,
  };
}

// ── Rules on the server the platform does not manage (Super Admin) ──────────────────────────────────────────

const OWNER_WORDS = {
  customer: 'Set up directly on the server', sample: 'FreeSWITCH examples', fscc: 'Contact center (FS-CC)',
};
// FS-ENRS's own rules: 'enrs' and 'enrs-legacy' (the enrs_ivr_<number> rules it really generated, per ownership.js).
const PLATFORM_OWNERS = new Set(['enrs', 'enrs-legacy']);

/** From the inspection summary: rule counts by owner, platform rules excluded. Informational, never a problem. */
export function unmanagedPart(inspection, error) {
  if (!inspection) return { available: false, reason: error || 'The phone system could not be checked.' };
  const groups = Object.entries(inspection.summary?.byOwner || {})
    .filter(([owner]) => !PLATFORM_OWNERS.has(owner))
    .map(([owner, count]) => ({ owner, label: OWNER_WORDS[owner] || 'Other', count }))
    .sort((a, b) => b.count - a.count);
  return {
    available: true,
    total: groups.reduce((n, g) => n + g.count, 0),
    groups,
    complete: Boolean(inspection.complete),
    checkedAt: inspection.inspectedAt ?? null,
  };
}

// ── Needs attention ─────────────────────────────────────────────────────────────────────────────────────────

const BAD_TRUNK = new Set(['down', 'not_signed_in', 'not_running']);
const WARN_TRUNK = new Set(['removing', 'off_running']);

/** Rows for "Needs attention", most serious first. Each links to the page that fixes it. */
export function attentionItems({ calling, trunks, ivr, platform }) {
  const out = [];
  if (calling?.state === 'down') out.push({ tone: 'bad', text: calling.text, link: platform ? '/deployment' : null });
  if (calling?.state === 'warn') out.push({ tone: 'warn', text: calling.text, link: platform ? '/deployment' : null });
  if (trunks && trunks.available === false) {
    out.push({ tone: 'warn', text: Array.isArray(trunks.items) ? 'Trunk states could not be read from the phone system.' : 'Trunks could not be checked.', link: null });
  }
  if (ivr && ivr.available === false) out.push({ tone: 'warn', text: 'IVR deploys could not be checked.', link: null });
  for (const t of trunks?.items || []) {
    if (!t.problem) continue;
    const runtimeBad = BAD_TRUNK.has(t.state);
    const why = runtimeBad || WARN_TRUNK.has(t.state) ? t.stateText : t.appliedText;
    out.push({ tone: runtimeBad || t.applied === 'failed' ? 'bad' : 'warn', text: `${t.kind} “${t.name}”: ${lowerFirst(why)}.`, link: '/settings/gateways' });
  }
  if (ivr?.sharedFile?.problem) {
    out.push({ tone: ivr.sharedFile.state === 'restored' ? 'warn' : 'bad', text: `IVR call flows on the phone system: ${lowerFirst(ivr.sharedFile.text)}.`, link: '/deployment' });
  }
  if (ivr?.failed) out.push({ tone: 'bad', text: `${ivr.failed} IVR${ivr.failed === 1 ? '' : 's'} failed to deploy.`, link: '/deployment' });
  if (ivr?.pending) out.push({ tone: 'warn', text: `${ivr.pending} IVR${ivr.pending === 1 ? ' is' : 's are'} published but not deployed yet.`, link: '/deployment' });
  const rank = { bad: 0, warn: 1 };
  return out.sort((a, b) => rank[a.tone] - rank[b.tone]);
}
