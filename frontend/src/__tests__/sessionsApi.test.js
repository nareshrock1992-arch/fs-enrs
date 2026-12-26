// 0d PR 2: the session endpoints the pages call (method + path), and a 503 from them.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('socket.io-client', () => ({ io: () => ({ on() { return this; }, emit() {}, connected: false }) }));
const mem = new Map();
vi.stubGlobal('localStorage', { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });

const b64url = (o) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: () => null } });

let fetchMock;
async function boot(role = 'ADMIN', reply = res(200, { items: [], total: 0 })) {
  vi.resetModules();
  mem.clear();
  mem.set('enrs_token', `h.${b64url({ userId: 1, exp: Math.floor(Date.now() / 1000) + 600 })}.s`);
  mem.set('enrs_user', JSON.stringify({ id: 1, role }));
  fetchMock = vi.fn(async () => reply);
  vi.stubGlobal('fetch', fetchMock);
  return (await import('../api/client.js')).api;
}
const call = (i = 0) => [fetchMock.mock.calls[i][0], fetchMock.mock.calls[i][1].method];
const SID = '11111111-2222-3333-4444-555555555555';

beforeEach(() => { fetchMock = null; });

describe('session endpoints', () => {
  it('list with filters', async () => {
    const api = await boot();
    await api.security.sessions({ status: 'recent', q: 'zz', limit: 50, offset: 50 });
    expect(call()).toEqual(['/api/v1/security/sessions?status=recent&q=zz&limit=50&offset=50', 'GET']);
  });
  it('Super Admin with a tenant selected: tenant_id is added (header selector)', async () => {
    const api = await boot('SUPER_ADMIN');
    mem.set('enrs_active_tenant', JSON.stringify({ id: 4, name: 'ZZ TEST Org' }));
    await api.security.sessions({ status: 'live' });
    expect(call()[0]).toBe('/api/v1/security/sessions?status=live&tenant_id=4');
  });
  it('end one, end all of a user, own sessions', async () => {
    const api = await boot();
    await api.security.endSession(SID);
    await api.security.endUserSessions(9);
    await api.mySessions();
    await api.endMySession(SID);
    await api.endOtherSessions();
    expect([0, 1, 2, 3, 4].map(call)).toEqual([
      [`/api/v1/security/sessions/${SID}/end`, 'POST'],
      ['/api/v1/security/users/9/end-sessions', 'POST'],
      ['/api/v1/auth/sessions', 'GET'],
      [`/api/v1/auth/sessions/${SID}/end`, 'POST'],
      ['/api/v1/auth/sessions/end-others', 'POST'],
    ]);
  });
  it('503 auth_unavailable: a temporary error, nobody signed out', async () => {
    const api = await boot('ADMIN', res(503, { code: 'auth_unavailable', error: 'x' }));
    const { isUnavailable } = await import('../pages/security/sessionsModel.js');
    const err = await api.security.sessions({ status: 'live' }).catch((e) => e);
    expect(err.status).toBe(503);
    expect(isUnavailable(err)).toBe(true);
    expect(mem.get('enrs_token')).toBeTruthy();
  });
  it('own current session refused with use_sign_out', async () => {
    const api = await boot('ADMIN', res(400, { code: 'use_sign_out', error: 'Use Sign out' }));
    const { endErrorText } = await import('../pages/security/sessionsModel.js');
    const err = await api.security.endSession(SID).catch((e) => e);
    expect(endErrorText(err)).toMatch(/Use Sign out/);
  });
});
