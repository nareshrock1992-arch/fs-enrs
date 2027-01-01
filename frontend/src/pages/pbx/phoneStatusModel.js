// PBX REL-1 slice 2 — Phone system status: pure helpers (wording and tones), tested without a browser.
// Same words as System Health's uptimeText (kept here: System Health imports this section, so no import back).
export function uptimeText(sec) {
  if (sec == null) return '';
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d} day${d === 1 ? '' : 's'}${h ? ` ${h} h` : ''}`;
  if (h) return `${h} h ${m} min`;
  return `${m} min`;
}

export const DOT = { ok: 'bg-status-success', warn: 'bg-status-warning', bad: 'bg-status-danger', off: 'bg-text-muted' };
export const TEXT_TONE = { ok: 'text-status-success', warn: 'text-status-warning', bad: 'text-status-danger', off: 'text-text-muted' };

/** "today 10:42" / "2 Jan 10:42" (local), or "" when unknown. */
export function whenText(iso, now = new Date()) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === now.toDateString() ? `today ${time}` : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
}

const TRUNK_TONE = { signed_in: 'ok', by_address: 'ok', unchecked: 'off', connecting: 'warn', not_applied: 'off', off: 'off', unknown: 'off',
  down: 'bad', not_signed_in: 'bad', not_running: 'bad' };
export function trunkTone(t) {
  const base = TRUNK_TONE[t.state] || 'off';
  if (base === 'bad') return 'bad';
  if (t.applied === 'failed') return 'bad';
  if (t.problem) return 'warn';
  return base;
}
export const ivrTone = (i) => ({ applied: 'ok', pending: 'warn', failed: 'bad' }[i.state] || 'off');
const CHANGE_TONE = { applied: 'ok', pending: 'warn', failed: 'bad', never: 'off' };

/** The most recent change applied to the phone system (IVR deploy or trunk apply), in words. */
export function lastChange(data) {
  const cands = [];
  const iv = data?.ivr?.last, tr = data?.trunks?.lastApplied;
  if (iv?.at) cands.push({ at: iv.at, what: `IVR “${iv.name}”`, text: iv.text, tone: CHANGE_TONE[iv.state] || 'off' });
  if (tr?.at) cands.push({ at: tr.at, what: `Trunk “${tr.name}”`, text: tr.text, tone: CHANGE_TONE[tr.state] || 'off' });
  cands.sort((a, b) => new Date(b.at) - new Date(a.at));
  return cands[0] || null;
}

/** Tiles at the top. showCalling=false on System Health, where the contact-center checks already show FreeSWITCH. */
export function tiles(data, { showCalling = true, platform = false } = {}) {
  if (!data) return [];
  const out = [];
  if (showCalling && data.calling) {
    const c = data.calling;
    out.push({
      id: 'calling', label: 'Calling',
      // warn is either a stopped SIP profile (Super Admin) or no answer to the status check in time
      value: c.state === 'down' ? 'Not reachable' : c.state === 'warn' ? (c.cause === 'profiles' ? 'Working, check profiles' : 'Not answering in time') : 'Working',
      sub: platform && c.state !== 'down' ? [c.version && `FreeSWITCH ${c.version}`, c.uptimeSec != null && `up ${uptimeText(c.uptimeSec)}`].filter(Boolean).join(' · ') : '',
      tone: c.state === 'down' ? 'bad' : c.state === 'warn' ? 'warn' : 'ok',
    });
  }
  const t = data.trunks || {};
  if (!Array.isArray(t.items)) {
    out.push({ id: 'trunks', label: 'Trunks and PBX connections', value: 'Not checked', sub: t.reason || '', tone: 'off' });
  } else if (!t.total) {
    out.push({ id: 'trunks', label: 'Trunks and PBX connections', value: 'None set up', sub: '', tone: 'off' });
  } else if (t.available === false) {
    out.push({ id: 'trunks', label: 'Trunks and PBX connections', value: `${t.total} set up`, sub: 'Their state could not be read', tone: 'warn' });
  } else {
    out.push({
      id: 'trunks', label: 'Trunks and PBX connections', value: `${t.up} of ${t.total} connected`,
      sub: t.problems ? `${t.problems} need${t.problems === 1 ? 's' : ''} attention`
        : t.unchecked ? `${t.unchecked} not checked (keep-alive off)` : 'All fine',
      tone: t.items.some((i) => trunkTone(i) === 'bad') ? 'bad' : t.problems ? 'warn' : t.unchecked && !t.up ? 'off' : 'ok',
    });
  }
  const last = lastChange(data);
  const shared = data.ivr?.sharedFile;
  const unread = [data.ivr?.available === false && 'IVR deploys', data.trunks?.available === false && !Array.isArray(data.trunks?.items) && 'trunks'].filter(Boolean);
  if (!last && unread.length) {
    out.push({ id: 'last', label: 'Last deploy', value: 'Not checked', sub: `${unread.join(' and ')} could not be read`, tone: 'warn' });
  } else {
    out.push({
      id: 'last', label: 'Last deploy',
      value: last ? last.what : 'No deploys yet',
      sub: shared?.problem ? `IVR call flows: ${shared.text.charAt(0).toLowerCase()}${shared.text.slice(1)}` : last ? `${last.text} · ${whenText(last.at)}` : '',
      tone: shared?.problem ? (shared.state === 'restored' ? 'warn' : 'bad') : last ? last.tone : 'off',
    });
  }
  if (platform && data.unmanaged) {
    const u = data.unmanaged;
    out.push(u.available
      ? { id: 'unmanaged', label: 'Not managed by the platform', value: `${u.total} rule${u.total === 1 ? '' : 's'}`,
        sub: u.groups.slice(0, 2).map((g) => `${g.count} ${/^FreeSWITCH|^FS-/.test(g.label) ? g.label : g.label.charAt(0).toLowerCase() + g.label.slice(1)}`).join(' · ') || 'None', tone: 'off' }
      : { id: 'unmanaged', label: 'Not managed by the platform', value: 'Not checked', sub: u.reason || '', tone: 'off' });
  }
  return out;
}

/** Plain words for a failed load. */
export function statusErrorText(e) {
  if (e?.status === 403) return 'Only administrators can see the phone system status.';
  if (e?.status === 429) return 'Checked too often in a short time. It will update again in a moment.';
  return 'The phone system status could not be loaded. Please try again.';
}
