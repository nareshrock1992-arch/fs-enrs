// Session state the API client, the live socket and the page share (0d).
// No imports from client.js or socket.js, so both can use it without a cycle.
//
// - Real activity: X-User-Active is sent only within 60 s of a key, click/tap or window focus.
//   Polling alone never counts, so an unattended screen still times out on the server.
// - Session end time from X-Session-Expires-At, for the "Your session ends at HH:MM" banner.
// - "Service temporarily unavailable" while the server cannot check sessions (503 auth_unavailable).
// - The one place that ends the session in this tab, with the reason in the admin's words.

export const ACTIVE_WINDOW_MS = 60_000;
export const WARN_BEFORE_MS   = 10 * 60_000;
export const END_REASON_KEY   = 'enrs_session_end';     // sessionStorage: why the last session ended
export const RETURN_TO_KEY    = 'enrs_return_to';       // sessionStorage: where to go after signing in

// ── Real user activity ───────────────────────────────────────────────────────
let lastActiveAt = 0;
export function markUserActive(now = Date.now()) { lastActiveAt = now; }
export function isUserActive(now = Date.now()) {
  return lastActiveAt > 0 && now - lastActiveAt <= ACTIVE_WINDOW_MS;
}

/**
 * Listens for real interaction: a key, a click/tap (pointerdown) or the window gaining focus.
 * Focus moving between fields inside the page is not counted (code can do that on its own).
 * Returns a function that removes the listeners.
 */
export function installActivityListeners(target = typeof window !== 'undefined' ? window : null) {
  if (!target?.addEventListener) return () => {};
  const onInput = () => markUserActive();
  const onFocus = e => { if (!e || e.target === target) markUserActive(); };
  const opts = { capture: true, passive: true };
  target.addEventListener('keydown', onInput, opts);
  target.addEventListener('pointerdown', onInput, opts);
  target.addEventListener('focus', onFocus);
  return () => {
    target.removeEventListener('keydown', onInput, opts);
    target.removeEventListener('pointerdown', onInput, opts);
    target.removeEventListener('focus', onFocus);
  };
}

// ── Small observable state for the banners ───────────────────────────────────
let state = { expiresAt: null, unavailable: false };
const listeners = new Set();
function set(patch) {
  const next = { ...state, ...patch };
  if (next.expiresAt === state.expiresAt && next.unavailable === state.unavailable) return;
  state = next;
  for (const fn of listeners) fn();
}
export function getSessionState() { return state; }
export function subscribeSession(fn) { listeners.add(fn); return () => listeners.delete(fn); }

/** Records the server's session end time (ISO text from X-Session-Expires-At); ignores unreadable values. */
export function noteSessionExpiry(iso) {
  if (!iso) return;
  const ms = Date.parse(iso);
  if (Number.isFinite(ms)) set({ expiresAt: ms });
}
export function setServiceUnavailable(unavailable) { set({ unavailable: !!unavailable }); }

/** True from 10 minutes before the session's end time. */
export function expiryWarningDue(expiresAt, now = Date.now()) {
  return Number.isFinite(expiresAt) && expiresAt - now <= WARN_BEFORE_MS;
}

/** "HH:MM" in the viewer's local time. */
export function formatEndTime(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** No network, rate-limited (429) or a server fault (5xx): keep the token and try again later. */
export function isTemporaryRefusal(r) {
  return !r?.token && (r?.status === 0 || r?.status === 429 || r?.status >= 500);
}

// ── Why a session ended, in the admin's words ────────────────────────────────
const REASONS = {
  ended:      'An administrator ended it.',
  signed_out: 'You signed out in another window or tab.',
  idle:       'It timed out after a period without activity.',
  expired:    'It reached the maximum session length.',
  revoked:    'It was signed out elsewhere, or your account was changed.',
  no_session: 'It is no longer valid.',
};
export function endReasonText(reason) { return REASONS[reason] || REASONS.no_session; }

/** Remembers a page (router path, e.g. "/ers/incidents?x=1") to return to after signing in. */
export function rememberReturnTo(path) {
  try {
    if (typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') && !path.startsWith('/login')) {
      sessionStorage.setItem(RETURN_TO_KEY, path);
    }
  } catch {}
}
/** The remembered page, once (then forgotten); only same-app paths. */
export function takeReturnTo() {
  try {
    const p = sessionStorage.getItem(RETURN_TO_KEY);
    sessionStorage.removeItem(RETURN_TO_KEY);
    return p && p.startsWith('/') && !p.startsWith('//') ? p : null;
  } catch { return null; }
}
/** The reason the last session ended (kept until the next sign-in, so a reload still shows it). */
export function peekEndReason() {
  try { return sessionStorage.getItem(END_REASON_KEY); } catch { return null; }
}
export function noteEndReason(reason) {
  try { sessionStorage.setItem(END_REASON_KEY, reason || 'no_session'); } catch {}
}
export function forgetEndReason() {
  try { sessionStorage.removeItem(END_REASON_KEY); } catch {}
}

function clearLocalSession() {
  localStorage.removeItem('enrs_token');
  localStorage.removeItem('enrs_user');
  localStorage.removeItem('enrs_active_tenant');
  set({ expiresAt: null, unavailable: false });
}

/** Clears this tab's session state after a sign-out (the server side is ended by /auth/logout). */
export function clearSessionState() { set({ expiresAt: null, unavailable: false }); }

// ── This tab's own sign-out ──────────────────────────────────────────────────
// While it runs, a 401 or client:revoked is the expected result of signing out, not a revoke.
let signingOut = false;
const signOutHooks = new Set();   // { stop, resume }: the socket registers one (no import cycle)
export function registerSignOutHooks(hooks) { signOutHooks.add(hooks); return () => signOutHooks.delete(hooks); }
export function isSigningOut() { return signingOut; }
export function beginSignOut() {
  signingOut = true;
  for (const h of signOutHooks) { try { h.stop?.(); } catch {} }
}
/** The sign-out did not happen (server unavailable): carry on as before. */
export function cancelSignOut() {
  signingOut = false;
  for (const h of signOutHooks) { try { h.resume?.(); } catch {} }
}
/** A new sign-in: the previous sign-out is over. */
export function resetSignOut() { signingOut = false; }

let ending = false;
/**
 * The server ended this session (401 session_revoked, a refused refresh, or socket client:revoked).
 * Clears local state, keeps the page to return to, and opens the login page, which shows
 * "Your session has ended" with the reason. Runs once per page; ignored during our own sign-out.
 */
export function endSession(reason) {
  if (ending || signingOut) return;
  ending = true;
  const base = import.meta.env.BASE_URL || '/';
  try {
    sessionStorage.setItem(END_REASON_KEY, reason || 'no_session');
    const path = window.location.pathname || '';
    const rel = path.startsWith(base) ? `/${path.slice(base.length)}` : path;
    rememberReturnTo(`${rel}${window.location.search || ''}`);
  } catch {}
  clearLocalSession();
  window.location.href = base + 'login';
}

/** Tests only: reset module state between cases. */
export function _resetSessionForTests() {
  lastActiveAt = 0; ending = false; signingOut = false; signOutHooks.clear();
  state = { expiresAt: null, unavailable: false }; listeners.clear();
}
