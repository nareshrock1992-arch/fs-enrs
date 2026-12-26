// 0d PR 1 (browser side): one shared refresh (also across tabs and for the live socket),
// no sign-out while the server is briefly unable to check sessions, a clear "Your session has
// ended" with the reason, X-User-Active only after real interaction, the 10-minute warning,
// and sign-out that works with an expired access token.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Fake socket.io client: records handlers and emits so tests can drive server events.
const fakeSocket = { connected: true, handlers: {}, emitted: [] };
fakeSocket.on = (ev, fn) => { fakeSocket.handlers[ev] = fn; return fakeSocket; };
fakeSocket.emit = (ev, data) => { fakeSocket.emitted.push([ev, data]); };
vi.mock('socket.io-client', () => ({ io: () => fakeSocket }));

const mem = new Map();
const ses = new Map();
const store = m => ({
  getItem: k => (m.has(k) ? m.get(k) : null),
  setItem: (k, v) => m.set(k, String(v)),
  removeItem: k => m.delete(k),
});
vi.stubGlobal('localStorage', store(mem));
vi.stubGlobal('sessionStorage', store(ses));

const b64url = o => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = (exp, n = 1) => `h.${b64url({ userId: 1, exp, n })}.s`;
const nowSec = () => Math.floor(Date.now() / 1000);
const USER = { id: 1, email: 'zz-test@example.test', role: 'ADMIN' };
const json = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300, status,
  json: async () => body,
  headers: { get: k => headers[k] ?? null },
});
const isRefresh = url => url.endsWith('/auth/refresh');
const refreshCalls = f => f.mock.calls.filter(([url]) => isRefresh(url)).length;
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

async function boot({ token = jwt(nowSec() + 600), fetchImpl, locks } = {}) {
  vi.resetModules();
  mem.clear(); ses.clear();
  fakeSocket.handlers = {}; fakeSocket.emitted = []; fakeSocket.connected = true;
  if (token) mem.set('enrs_token', token);
  mem.set('enrs_user', JSON.stringify(USER));
  vi.stubGlobal('window', { location: { href: '', pathname: '/ers/incidents', search: '?page=2' } });
  vi.stubGlobal('navigator', locks ? { locks } : {});
  const fetchMock = vi.fn(fetchImpl || (async () => json(200, { ok: true })));
  vi.stubGlobal('fetch', fetchMock);
  const session = await import('../api/session.js');
  const client = await import('../api/client.js');
  client._setRefreshRetryDelaysForTests([1, 1]);
  return { ...client, session, fetchMock };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('shared refresh', () => {
  it('concurrent callers in one tab share one /auth/refresh', async () => {
    const fresh = jwt(nowSec() + 900, 2);
    const { refreshAccessToken, fetchMock } = await boot({
      fetchImpl: async () => { await tick(10); return json(200, { token: fresh }); },
    });
    const results = await Promise.all([refreshAccessToken(), refreshAccessToken(), refreshAccessToken()]);
    expect(refreshCalls(fetchMock)).toBe(1);
    expect(results.every(r => r.token === fresh)).toBe(true);
    expect(mem.get('enrs_token')).toBe(fresh);
  });

  it('uses the cross-tab lock; a token another tab renewed meanwhile is used without rotating again', async () => {
    let release;
    const held = new Promise(r => { release = r; });
    const locks = { request: vi.fn(async (_name, fn) => { await held; return fn(); }) };
    const { refreshAccessToken, fetchMock } = await boot({ token: jwt(nowSec() - 5), locks });
    const p = refreshAccessToken();
    const otherTab = jwt(nowSec() + 900, 3);
    mem.set('enrs_token', otherTab);         // the other tab finished its renewal and stored it
    release();
    expect(await p).toEqual({ token: otherTab });
    expect(locks.request).toHaveBeenCalledWith('enrs-auth-refresh', expect.any(Function));
    expect(refreshCalls(fetchMock)).toBe(0);
  });
});

describe('server briefly unable to check sessions', () => {
  it('a 503 from refresh keeps the token, retries with back-off and shows the notice', async () => {
    const stale = jwt(nowSec() - 5);
    const { api, session, fetchMock } = await boot({
      token: stale,
      fetchImpl: async url => (isRefresh(url)
        ? json(503, { error: 'x', code: 'auth_unavailable' })
        : json(401, { code: 'session_revoked', reason: 'expired' })),
    });
    await expect(api.me()).rejects.toMatchObject({ code: 'auth_unavailable' });
    expect(mem.get('enrs_token')).toBe(stale);
    expect(window.location.href).toBe('');
    expect(session.getSessionState().unavailable).toBe(true);
    expect(refreshCalls(fetchMock)).toBeGreaterThan(2);   // pre-send try + back-off retries
  });

  it('a 503 auth_unavailable on an API call never signs out; the next success clears the notice', async () => {
    let down = true;
    const { api, session } = await boot({
      fetchImpl: async () => (down ? json(503, { error: 'x', code: 'auth_unavailable' }) : json(200, { ok: true })),
    });
    await expect(api.me()).rejects.toMatchObject({ status: 503 });
    expect(mem.has('enrs_token')).toBe(true);
    expect(window.location.href).toBe('');
    expect(session.getSessionState().unavailable).toBe(true);
    down = false;
    await api.me();
    expect(session.getSessionState().unavailable).toBe(false);
  });
});

describe('session ended by the server', () => {
  it('one refresh attempt, then the login page with the reason in admin words', async () => {
    const { api, session, fetchMock } = await boot({
      fetchImpl: async () => json(401, { error: 'x', code: 'session_revoked', reason: 'ended' }),
    });
    await expect(api.me()).rejects.toThrow();
    expect(refreshCalls(fetchMock)).toBe(1);
    expect(window.location.href).toBe('/login');
    expect(mem.has('enrs_token')).toBe(false);
    expect(mem.has('enrs_user')).toBe(false);
    expect(session.peekEndReason()).toBe('ended');
    expect(session.endReasonText('ended')).toBe('An administrator ended it.');
    expect(session.endReasonText('signed_out')).toBe('You signed out in another window or tab.');
    expect(session.endReasonText('idle')).toMatch(/timed out/);
    expect(session.endReasonText('revoked')).toMatch(/signed out elsewhere/);
    expect(session.endReasonText('expired')).toMatch(/maximum session length/);
    expect(session.endReasonText('something-new')).toBe('It is no longer valid.');
    expect(ses.get('enrs_return_to')).toBe('/ers/incidents?page=2');
  });

  it('a renewed token that is refused again ends the session instead of looping', async () => {
    const fresh = jwt(nowSec() + 900, 2);
    const { api, session, fetchMock } = await boot({
      fetchImpl: async url => (isRefresh(url) ? json(200, { token: fresh }) : json(401, { code: 'session_revoked', reason: 'revoked' })),
    });
    await expect(api.me()).rejects.toThrow();
    expect(refreshCalls(fetchMock)).toBe(1);
    expect(session.peekEndReason()).toBe('revoked');
  });
});

describe('X-User-Active', () => {
  it('is sent only within 60 s of a real key, click or window focus — not for polling alone', async () => {
    const { api, session, fetchMock } = await boot();
    const header = () => fetchMock.mock.calls.at(-1)[1].headers['X-User-Active'];
    await api.dashMetrics();
    expect(header()).toBeUndefined();

    const win = new EventTarget();
    const remove = session.installActivityListeners(win);
    win.dispatchEvent(new Event('keydown'));
    await api.dashMetrics();
    expect(header()).toBe('1');

    const t0 = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(t0 + 61_000);
    await api.dashMetrics();
    expect(header()).toBeUndefined();

    win.dispatchEvent(new Event('focus'));
    await api.dashMetrics();
    expect(header()).toBe('1');
    remove();
  });
});

describe('session end warning', () => {
  it('reads X-Session-Expires-At and warns from 10 minutes before', async () => {
    const end = new Date(Date.now() + 30 * 60_000);
    const { api, session } = await boot({
      fetchImpl: async () => json(200, { ok: true }, { 'X-Session-Expires-At': end.toISOString() }),
    });
    await api.me();
    const { expiresAt } = session.getSessionState();
    expect(expiresAt).toBe(end.getTime());
    expect(session.expiryWarningDue(expiresAt, end.getTime() - 11 * 60_000)).toBe(false);
    expect(session.expiryWarningDue(expiresAt, end.getTime() - 10 * 60_000)).toBe(true);
    expect(session.expiryWarningDue(expiresAt, end.getTime() - 60_000)).toBe(true);
    expect(session.expiryWarningDue(null)).toBe(false);
    expect(session.formatEndTime(new Date(2026, 0, 1, 9, 5).getTime())).toBe('09:05');
  });
});

describe('live socket', () => {
  it('renews through the page\'s shared refresh, never its own', async () => {
    const fresh = jwt(nowSec() + 900, 2);
    const { api, fetchMock } = await boot({
      token: jwt(nowSec() - 5),
      fetchImpl: async url => { if (isRefresh(url)) { await tick(10); return json(200, { token: fresh }); } return json(200, {}); },
    });
    await import('../api/socket.js');
    fakeSocket.handlers['auth.error']('Invalid token');
    await api.me();
    await tick(20);
    expect(refreshCalls(fetchMock)).toBe(1);
    expect(fakeSocket.emitted).toContainEqual(['authenticate', { token: fresh }]);
  });

  it('client:revoked ends the session like a 401 revoke', async () => {
    await boot();
    const session = await import('../api/session.js');
    await import('../api/socket.js');
    fakeSocket.handlers['client:revoked']({ reason: 'idle' });
    expect(window.location.href).toBe('/login');
    expect(mem.has('enrs_token')).toBe(false);
    expect(session.peekEndReason()).toBe('idle');
  });

  it('auth.unavailable retries authentication with back-off and stays signed in', async () => {
    const token = jwt(nowSec() + 600);
    await boot({ token });
    const session = await import('../api/session.js');
    await import('../api/socket.js');
    vi.useFakeTimers();
    fakeSocket.handlers['auth.unavailable']();
    expect(session.getSessionState().unavailable).toBe(true);
    expect(fakeSocket.emitted).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fakeSocket.emitted).toEqual([['authenticate', { token }]]);
    fakeSocket.handlers['auth.unavailable']();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fakeSocket.emitted.length).toBe(1);             // second wait is longer (4 s)
    await vi.advanceTimersByTimeAsync(2000);
    expect(fakeSocket.emitted.length).toBe(2);
    fakeSocket.handlers.authenticated();
    expect(session.getSessionState().unavailable).toBe(false);
    expect(mem.get('enrs_token')).toBe(token);
  });
});

describe('sign out', () => {
  beforeEach(() => vi.useRealTimers());

  it('calls /auth/logout with only the cookie when the access token has expired, with no refresh', async () => {
    const { api, fetchMock } = await boot({ token: jwt(nowSec() - 60) });
    await api.logout();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/auth/logout', { method: 'POST', credentials: 'include', headers: {} });
  });

  it('sends a valid access token, never throws, and the store clears local state', async () => {
    const token = jwt(nowSec() + 600);
    const { api, fetchMock } = await boot({ token, fetchImpl: async () => json(200, {}) });
    await expect(api.logout()).resolves.toEqual({ ok: true });
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ Authorization: `Bearer ${token}` });
    const { useAuthStore } = await import('../store/authStore.js');
    useAuthStore.getState().logout();
    expect(mem.has('enrs_token')).toBe(false);
    expect(mem.has('enrs_user')).toBe(false);
    expect(fakeSocket.emitted).toContainEqual(['deauthenticate', undefined]);
  });
});

describe('fix round: 429 and own sign-out', () => {
  it('a 429 from refresh is temporary: token kept, retried, notice shown, no sign-out', async () => {
    const stale = jwt(nowSec() - 5);
    const { api, session, fetchMock } = await boot({
      token: stale,
      fetchImpl: async url => (isRefresh(url) ? json(429, { error: 'Too many requests' }) : json(401, {})),
    });
    await expect(api.me()).rejects.toMatchObject({ code: 'auth_unavailable' });
    expect(mem.get('enrs_token')).toBe(stale);
    expect(window.location.href).toBe('');
    expect(session.peekEndReason()).toBeNull();
    expect(session.getSessionState().unavailable).toBe(true);
    expect(refreshCalls(fetchMock)).toBeGreaterThan(2);
  });

  it('the socket treats a 429 refresh as temporary and retries instead of signing out', async () => {
    const stale = jwt(nowSec() - 5);
    await boot({ token: stale, fetchImpl: async () => json(429, {}) });
    const session = await import('../api/session.js');
    await import('../api/socket.js');
    fakeSocket.handlers['auth.error']('Invalid token');
    await tick(5);
    expect(window.location.href).toBe('');
    expect(mem.get('enrs_token')).toBe(stale);
    expect(session.getSessionState().unavailable).toBe(true);
  });

  it('own sign-out stops the socket before /auth/logout and ignores client:revoked and 401s meanwhile', async () => {
    const order = [];
    let finish;
    const { api, fetchMock } = await boot({
      fetchImpl: async url => {
        if (url.endsWith('/auth/logout')) { order.push('logout'); await new Promise(r => { finish = r; }); return json(200, {}); }
        return json(401, { code: 'session_revoked', reason: 'signed_out' });
      },
    });
    const session = await import('../api/session.js');
    await import('../api/socket.js');
    const emit = fakeSocket.emit;
    fakeSocket.emit = (ev, d) => { order.push(ev); emit(ev, d); };
    const out = api.logout();
    await tick(0);
    expect(order).toEqual(['deauthenticate', 'logout']);
    fakeSocket.handlers['client:revoked']({ reason: 'signed_out' });
    await expect(api.me()).rejects.toMatchObject({ status: 401 });
    expect(refreshCalls(fetchMock)).toBe(0);
    expect(window.location.href).toBe('');
    expect(session.peekEndReason()).toBeNull();
    finish();
    expect(await out).toEqual({ ok: true });
  });

  it('no network, 429 or 5xx on /auth/logout keep local state; 401 (already gone) clears it', async () => {
    const token = jwt(nowSec() + 600);
    for (const fail of [async () => { throw new Error('offline'); }, async () => json(429, {}), async () => json(500, {})]) {
      const { api } = await boot({ token, fetchImpl: fail });
      const session = await import('../api/session.js');
      await import('../api/socket.js');
      expect(await api.logout()).toEqual({ ok: false, unavailable: true });
      expect(mem.get('enrs_token')).toBe(token);
      expect(session.getSessionState().unavailable).toBe(true);
      await tick(0);
      expect(fakeSocket.emitted.at(-1)).toEqual(['authenticate', { token }]);   // socket reconnected
    }
    const { api } = await boot({ token, fetchImpl: async () => json(401, { code: 'session_revoked' }) });
    expect(await api.logout()).toEqual({ ok: true });
  });

  it('a 503 from /auth/logout keeps the session, shows the notice and resumes the socket', async () => {
    const token = jwt(nowSec() + 600);
    const { api } = await boot({ token, fetchImpl: async () => json(503, { code: 'auth_unavailable' }) });
    const session = await import('../api/session.js');
    await import('../api/socket.js');
    expect(await api.logout()).toEqual({ ok: false, unavailable: true });
    expect(mem.get('enrs_token')).toBe(token);
    expect(mem.has('enrs_user')).toBe(true);
    expect(session.getSessionState().unavailable).toBe(true);
    expect(session.isSigningOut()).toBe(false);
    await tick(0);
    expect(fakeSocket.emitted).toEqual([['deauthenticate', undefined], ['authenticate', { token }]]);
  });
});
