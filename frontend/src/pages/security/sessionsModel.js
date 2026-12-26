// Security → Active sessions and "Your sessions" (0d PR 2): pure helpers, no React.
// The server decides who may see and end which session; this only decides what to show
// and puts the server's codes into the administrator's words.

export const SESSION_ADMIN_ROLES = ['SUPER_ADMIN', 'ADMIN'];

/** Security → Active sessions: Super Admin (all tenants) and tenant Admin (own tenant). */
export function canSeeSessions(user) {
  return !!user && SESSION_ADMIN_ROLES.includes(user.role);
}

export const VIEWS = [
  { id: 'live',   label: 'Signed in now' },
  { id: 'recent', label: 'Recently ended' },
];

export const ROLE_LABELS = {
  SUPER_ADMIN: 'Super Admin', ADMIN: 'Admin', SUPERVISOR: 'Supervisor', OPERATOR: 'Operator', VIEWER: 'Viewer',
};
export const roleLabel = (r) => ROLE_LABELS[r] || r || '—';

/** "Jane Doe" or the e-mail when there is no name. */
export const personName = (u) => u?.fullName || u?.email || 'this user';

/** "Chrome · Windows"; the device type when the browser could not be read; "Unknown device" otherwise. */
export function deviceText(s) {
  const parts = [s?.browser, s?.os].filter(Boolean);
  if (parts.length) return parts.join(' · ');
  return s?.device || 'Unknown device';
}

/** Short relative time: "just now", "5 min ago", "3 h ago", "2 days ago"; "—" when unknown. */
export function relativeTime(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

/** Exact local date and time for the hover title; '' when unknown. */
export function exactTime(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleString() : '';
}

// Reasons stored with a cut-off (backend: users.js cutOffReasons, authController, tenantController).
const CHANGE_REASONS = {
  password_changed: 'Password changed',
  password_reset:   'Password reset by an administrator',
  user_disabled:    'Account disabled',
  user_deleted:     'Account deleted',
  role_changed:     'Account changed',
  tenant_changed:   'Account changed',
  tenant_disabled:  'Organization disabled',
};

/** Whole hours between sign-in and the session's fixed end, when both are known. */
function lifetimeHours(s) {
  const a = Date.parse(s?.createdAt), b = Date.parse(s?.expiresAt);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return null;
  const h = Math.round((b - a) / 3_600_000);
  return h >= 1 ? h : null;
}

/**
 * Why an ended session ended, in plain words. `viewerId` is the person looking: ending one's own
 * other device reads "Signed out from another device", not "ended by an administrator".
 */
export function endedText(s, viewerId = null) {
  if (!s || s.status !== 'ended') return '';
  switch (s.endKind) {
    case 'signed_out': return 'Signed out';
    case 'idle':       return 'Timed out after inactivity';
    case 'expired': {
      const h = lifetimeHours(s);
      return h ? `Reached the ${h}-hour limit` : 'Reached the maximum session length';
    }
    case 'ended': {
      const by = s.endedBy;
      if (by && by.id != null && s.user && by.id === s.user.id) return 'Signed out from another device';
      if (by && viewerId != null && by.id === viewerId) return 'Ended by you';
      // id null: the server names no person (e.g. "Platform administrator" for a tenant admin's view).
      if (by && by.id == null) return by.fullName && /administrator/i.test(by.fullName) ? `Ended by a ${by.fullName.toLowerCase()}` : 'Ended by an administrator';
      return by?.fullName ? `Ended by an administrator (${by.fullName})` : 'Ended by an administrator';
    }
    case 'revoked': {
      const words = [...new Set(String(s.endReason || '').split(',').map((r) => CHANGE_REASONS[r.trim()]).filter(Boolean))];
      return words.length ? words.join(', ') : 'Account changed';
    }
    case 'reuse': return 'Ended for safety: an old sign-in was used again';
    default:      return 'Ended';
  }
}

/**
 * What a row offers. The caller's own current session is never ended here (it says "This device"
 * and points to Sign out); "End all" is not offered for one's own account (use "Your sessions").
 */
export function rowActions(s, me) {
  const live = s?.status === 'live';
  const own = !!me && s?.user?.id === me.id;
  return {
    thisDevice: !!s?.current,
    endOne: live && !s?.current,
    endAll: live && !own,
  };
}

/** The server could not check sessions for a moment (503): a calm notice, not an error page. */
export function isUnavailable(e) {
  return e?.status === 503 || e?.code === 'auth_unavailable';
}

// ── Confirmations and results ────────────────────────────────────────────────
export function confirmEndOne(s) {
  const who = personName(s.user);
  return {
    title: 'End this session?',
    message: `${who} is signed out at once on that device (${deviceText(s)}). Anything not yet saved there is lost.\n`
      + 'Their other devices stay signed in. They can sign in again at any time.',
    confirmLabel: 'End session',
  };
}

export function confirmEndAll(s) {
  const who = personName(s.user);
  return {
    title: `End all sessions of ${who}?`,
    message: `${who} is signed out at once on every device. Anything not yet saved there is lost.\n`
      + 'They can sign in again at any time. To keep them out, disable the account in Users.',
    confirmLabel: 'End all sessions',
  };
}

export const endOneDone = (s) => `Session ended. ${personName(s.user)} is signed out on that device.`;
export function endAllDone(s, ended) {
  const who = personName(s.user);
  const n = Number(ended);
  if (!Number.isFinite(n)) return `${who} is signed out on every device.`;
  if (n === 0) return `${who} had no live sessions left.`;
  return `${n} session${n === 1 ? '' : 's'} ended. ${who} is signed out on every device.`;
}

/** Message for a refused end: own session (use Sign out), already ended, or the server's text. */
export function endErrorText(e) {
  if (e?.data?.code === 'use_sign_out') return 'This is your own session on this device. Use Sign out at the top right instead.';
  if (e?.status === 404 || e?.status === 409 || e?.data?.code === 'already_ended') return 'That session has already ended.';
  if (isUnavailable(e)) return 'Service temporarily unavailable. Nothing was changed; try again in a moment.';
  return e?.message ? `The session could not be ended: ${e.message}` : 'The session could not be ended.';
}

// ── Actions (api is passed in so tests can check the calls) ──────────────────
export const endOne = (api, s) => api.security.endSession(s.sid);
export const endAllOfUser = (api, s) => api.security.endUserSessions(s.user.id);

/** The list's rows, whatever key the server used. */
export const itemsOf = (r) => (Array.isArray(r?.items) ? r.items : Array.isArray(r?.sessions) ? r.sessions : []);

/** "Sign out other devices": one call ends all of the user's other sessions (this one stays). Resolves { ended }. */
export async function endOtherOwn(api) {
  const r = await api.endOtherSessions();
  const n = Number(r?.ended);
  return { ended: Number.isFinite(n) ? n : null };
}

/** Result text of "Sign out other devices". */
export function endOthersDone(ended) {
  if (ended === 0) return 'No other devices were signed in.';
  if (ended == null) return 'Your other devices are signed out.';
  return `${ended} other device${ended === 1 ? '' : 's'} signed out.`;
}
