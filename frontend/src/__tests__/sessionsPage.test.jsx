// 0d PR 2 (browser side): Security → Active sessions and "Your sessions". Who sees the page,
// what each row offers (never an end on the caller's own current session), the 503 notice,
// and the end reasons in plain words.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { renderToStaticMarkup } from 'react-dom/server';

const state = vi.hoisted(() => ({ user: null, activeTenantId: null, activeTenantName: null }));
vi.mock('../store/authStore.js', () => ({ useAuthStore: (sel) => sel(state) }));
vi.mock('../api/client.js', () => ({ api: new Proxy({}, { get: () => new Proxy({}, { get: () => vi.fn(() => new Promise(() => {})) }) }) }));

const { NAV } = await import('../components/layout/navigation.js');
const { visibleNav } = await import('../auth/permissions.js');
const { SessionRow } = await import('../pages/security/ActiveSessions.jsx');
const { default: ActiveSessions } = await import('../pages/security/ActiveSessions.jsx');
const M = await import('../pages/security/sessionsModel.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ME = { id: 7, role: 'ADMIN', email: 'zz-admin@example.test' };
const row = (over = {}) => ({
  sid: '11111111-2222-3333-4444-555555555555', sidShort: '11111111', current: false,
  user: { id: 9, email: 'zz-test@example.test', fullName: 'ZZ TEST User', role: 'OPERATOR' },
  tenant: { id: 2, name: 'ZZ TEST Org' }, ip: '10.0.0.5', browser: 'Chrome', os: 'Windows', device: 'desktop',
  createdAt: '2026-12-26T08:00:00Z', lastActiveAt: '2026-12-26T09:00:00Z', expiresAt: '2026-12-26T20:00:00Z',
  status: 'live', endKind: null, endReason: null, endedAt: null, endedBy: null, ...over,
});
const renderRow = (s, platform = false) => renderToStaticMarkup(
  <table><tbody><SessionRow s={s} me={ME} platform={platform} onEnd={() => {}} onEndAll={() => {}} /></tbody></table>);

beforeEach(() => { state.user = null; state.activeTenantId = null; state.activeTenantName = null; });

describe('who sees Security → Active sessions', () => {
  const links = (role) => visibleNav(NAV, { role }).flatMap((n) => (n.children ? n.children.map((c) => c.to) : [n.to]));
  it.each(['SUPER_ADMIN', 'ADMIN'])('%s: in the menu', (role) => {
    expect(links(role)).toContain('/security/sessions');
    expect(M.canSeeSessions({ role })).toBe(true);
  });
  it.each(['SUPERVISOR', 'OPERATOR', 'VIEWER'])('%s: not in the menu, no access', (role) => {
    expect(links(role)).not.toContain('/security/sessions');
    expect(M.canSeeSessions({ role })).toBe(false);
  });
  it('the route is behind the admin guard', () => {
    const app = readFileSync(path.resolve(__dirname, '../App.jsx'), 'utf8');
    expect(app).toMatch(/path="security\/sessions"\s+element=\{<RequireAdmin><ActiveSessions \/><\/RequireAdmin>\}/);
  });
  it('the page renders for both roles; the tenant note is Super Admin only', () => {
    state.user = { id: 1, role: 'SUPER_ADMIN' };
    expect(renderToStaticMarkup(<ActiveSessions />)).toContain('All organizations');
    state.user = { id: 2, role: 'ADMIN' };
    const html = renderToStaticMarkup(<ActiveSessions />);
    expect(html).toContain('Active sessions');
    expect(html).not.toContain('All organizations');
  });
});

describe('row actions', () => {
  it('another user\'s live session: end one and end all', () => {
    const html = renderRow(row());
    expect(html).toContain('End session');
    expect(html).toContain('>End all</button>');
    expect(html).toContain('aria-label="End all sessions of ZZ TEST User"');
    expect(html).toContain('Chrome · Windows');
    expect(html).toContain('ZZ TEST User');
  });
  it('own current session: "This device", no end button, points to Sign out', () => {
    const html = renderRow(row({ current: true, user: { ...ME, fullName: 'Me' } }));
    expect(html).toContain('This device');
    expect(html).toContain('sign out');
    expect(html).not.toContain('End session');
    expect(html).not.toContain('End all sessions');
    expect(M.rowActions(row({ current: true, user: { ...ME } }), ME)).toEqual({ thisDevice: true, endOne: false, endAll: false });
  });
  it('own other device: end that one, but no "end all" of oneself', () => {
    expect(M.rowActions(row({ user: { ...ME } }), ME)).toEqual({ thisDevice: false, endOne: true, endAll: false });
  });
  it('an ended session offers nothing and shows why it ended', () => {
    const html = renderRow(row({ status: 'ended', endKind: 'idle', endedAt: '2026-12-26T09:30:00Z' }));
    expect(html).not.toContain('End session');
    expect(html).toContain('Timed out after inactivity');
  });
  it('the tenant column is Super Admin only', () => {
    expect(renderRow(row(), true)).toContain('ZZ TEST Org');
    expect(renderRow(row(), false)).not.toContain('ZZ TEST Org');
  });
  it('the confirmations say plainly what happens', () => {
    expect(M.confirmEndOne(row()).message).toMatch(/^ZZ TEST User is signed out at once on that device \(Chrome · Windows\)/);
    expect(M.confirmEndOne(row()).message).toContain('other devices stay signed in');
    expect(M.confirmEndAll(row()).title).toBe('End all sessions of ZZ TEST User?');
    expect(M.confirmEndAll(row()).message).toContain('signed out at once on every device');
    expect(M.endAllDone(row(), 3)).toBe('3 sessions ended. ZZ TEST User is signed out on every device.');
    expect(M.endAllDone(row(), 0)).toBe('ZZ TEST User had no live sessions left.');
  });
  it('actions call the right API methods', async () => {
    const api = { security: { endSession: vi.fn(async () => ({ ended: 1 })), endUserSessions: vi.fn(async () => ({ ended: 2 })) } };
    await M.endOne(api, row());
    await M.endAllOfUser(api, row());
    expect(api.security.endSession).toHaveBeenCalledWith('11111111-2222-3333-4444-555555555555');
    expect(api.security.endUserSessions).toHaveBeenCalledWith(9);
  });
  it('"Sign out other devices" is one call to end-others', async () => {
    const api = { endOtherSessions: vi.fn(async () => ({ ended: 2 })), endMySession: vi.fn() };
    expect(await M.endOtherOwn(api)).toEqual({ ended: 2 });
    expect(api.endOtherSessions).toHaveBeenCalledTimes(1);
    expect(api.endMySession).not.toHaveBeenCalled();
    expect(M.endOthersDone(2)).toBe('2 other devices signed out.');
    expect(M.endOthersDone(1)).toBe('1 other device signed out.');
    expect(M.endOthersDone(0)).toBe('No other devices were signed in.');
  });
});

describe('errors', () => {
  it('503 is "temporarily unavailable", not an error page', () => {
    expect(M.isUnavailable({ status: 503 })).toBe(true);
    expect(M.isUnavailable({ status: 503, code: 'auth_unavailable' })).toBe(true);
    expect(M.isUnavailable({ status: 500 })).toBe(false);
    expect(M.endErrorText({ status: 503, code: 'auth_unavailable' })).toMatch(/temporarily unavailable/);
  });
  it('refusals in plain words', () => {
    expect(M.endErrorText({ status: 400, data: { code: 'use_sign_out' } })).toMatch(/Use Sign out/);
    expect(M.endErrorText({ status: 409, data: { code: 'already_ended' } })).toBe('That session has already ended.');
    expect(M.endErrorText({ status: 404 })).toBe('That session has already ended.');
  });
});

describe('why a session ended', () => {
  const ended = (endKind, over = {}) => M.endedText(row({ status: 'ended', endKind, ...over }), ME.id);
  it.each([
    ['signed_out', {}, 'Signed out'],
    ['idle', {}, 'Timed out after inactivity'],
    ['expired', {}, 'Reached the 12-hour limit'],
    ['expired', { createdAt: null }, 'Reached the maximum session length'],
    ['ended', { endedBy: { id: 3, fullName: 'ZZ TEST Admin' } }, 'Ended by an administrator (ZZ TEST Admin)'],
    ['ended', { endedBy: null }, 'Ended by an administrator'],
    ['ended', { endedBy: { id: null, fullName: 'Platform administrator' } }, 'Ended by a platform administrator'],
    ['ended', { endedBy: { id: null, fullName: null } }, 'Ended by an administrator'],
    ['ended', { endedBy: { id: 7, fullName: 'Me' } }, 'Ended by you'],
    ['ended', { endedBy: { id: 9, fullName: 'ZZ TEST User' } }, 'Signed out from another device'],
    ['revoked', { endReason: 'password_changed' }, 'Password changed'],
    ['revoked', { endReason: 'password_reset' }, 'Password reset by an administrator'],
    ['revoked', { endReason: 'role_changed,tenant_changed' }, 'Account changed'],
    ['revoked', { endReason: 'user_disabled' }, 'Account disabled'],
    ['revoked', { endReason: 'tenant_disabled' }, 'Organization disabled'],
    ['revoked', { endReason: null }, 'Account changed'],
    ['reuse', {}, 'Ended for safety: an old sign-in was used again'],
  ])('%s %j', (kind, over, text) => { expect(ended(kind, over)).toBe(text); });
  it('a live session has no end text', () => { expect(M.endedText(row(), ME.id)).toBe(''); });
});

describe('times and devices', () => {
  const now = Date.parse('2026-12-26T10:00:00Z');
  it('relative time', () => {
    expect(M.relativeTime('2026-12-26T09:59:30Z', now)).toBe('just now');
    expect(M.relativeTime('2026-12-26T09:55:00Z', now)).toBe('5 min ago');
    expect(M.relativeTime('2026-12-26T07:00:00Z', now)).toBe('3 h ago');
    expect(M.relativeTime('2026-12-24T09:00:00Z', now)).toBe('2 days ago');
    expect(M.relativeTime(null, now)).toBe('—');
  });
  it('device text', () => {
    expect(M.deviceText({ browser: 'Firefox', os: 'Linux' })).toBe('Firefox · Linux');
    expect(M.deviceText({ device: 'mobile' })).toBe('mobile');
    expect(M.deviceText({})).toBe('Unknown device');
  });
});
