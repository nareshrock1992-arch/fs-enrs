/**
 * 0d PR 1 — session layer with the REAL sessionService, auth middleware, media guard, auth routes and socketService;
 * only the database is a stub. Covers what a real database cannot show on demand: a database outage (503, fail
 * closed, nobody signed out), the socket revoke / generation counter, the pure decision for every reason, HS256
 * pinning and the validation of the new settings. The real-database behaviour is in integration/sessions.test.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import http from 'http';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const db = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../db/pool.js', () => ({
  query: db.query,
  withTransaction: vi.fn(async (fn) => fn(db.query)),
  pool: { connect: vi.fn() },
}));
vi.mock('../../services/eslService.js', () => ({ setSocketIO: vi.fn(), eslStatus: () => ({ connected: false }) }));

const { config } = await import('../../config/index.js');
const sessions = await import('../../services/sessionService.js');
const { requireAuth, optionalAuth } = await import('../../middleware/auth.js');
const { signMediaAccess, requireMediaAccess } = await import('../../middleware/mediaAccess.js');
const authRoutes = await import('../../routes/v1/auth.js');
const authRouter = authRoutes.default;
const { refreshLimitKey, refreshLimiter } = authRoutes;
const { withTransaction } = await import('../../db/pool.js');
const crypto = (await import('crypto')).default;
const { authenticateSocket, clearSocketAuth, initSocket, revokeSocketSessions, recentlyEndedReason, accessTokenLifetimeMs } = await import('../../services/socketService.js');

const SID = '11111111-2222-4333-8444-555555555555';
const claims = { id: 4, email: 'op@x.test', role: 'OPERATOR', tenantId: 10, sid: SID };
const tok = (c = claims, opts = {}) => jwt.sign(c, config.jwt.accessSecret, { expiresIn: '15m', ...opts });
const liveRow = (over = {}) => ({
  sid: SID, user_id: 4, session_tenant_id: 10, expires_at: new Date(Date.now() + 3600e3), ended_at: null, end_kind: null,
  live_exception_at: null, email: 'op@x.test', role: 'OPERATOR', user_tenant_id: 10, user_active: true, user_deleted: false,
  tenant_found: 10, tenant_active: true, tenant_deleted: false, is_expired: false, is_idle: false, touch_due: false,
  within_live_cap: true, rotation_salt: 'c2FsdC1mb3ItdW5pdC10ZXN0', ...over,
});
const dbDown = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
const writes = () => db.query.mock.calls.filter(([sql]) => /^\s*(UPDATE|INSERT|DELETE)/i.test(sql));

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/auth', authRouter);
app.get('/probe', requireAuth, (req, res) => res.json({ user: req.user }));
app.post('/probe', requireAuth, (req, res) => res.json({ ok: true }));
app.get('/opt', optionalAuth, (req, res) => res.json({ user: req.user ?? null }));
app.get('/media/:id/stream', requireMediaAccess('media', 'stream'), (req, res) => res.json({ user: req.user }));

beforeEach(() => {
  db.query.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('evaluateSession — one decision per reason', () => {
  const ev = (over, c = claims) => sessions.evaluateSession(over === null ? null : liveRow(over), c);
  it.each([
    ['unknown session', null, 'no_session', false],
    ['signed out', { ended_at: new Date(), end_kind: 'signed_out' }, 'signed_out', false],
    ['ended by an administrator', { ended_at: new Date(), end_kind: 'ended' }, 'ended', false],
    ['ended as expired', { ended_at: new Date(), end_kind: 'expired' }, 'expired', false],
    ['ended as idle', { ended_at: new Date(), end_kind: 'idle' }, 'idle', false],
    ['cut off', { ended_at: new Date(), end_kind: 'revoked' }, 'revoked', false],
    ['refresh re-use', { ended_at: new Date(), end_kind: 'reuse' }, 'revoked', false],
    ['user inactive', { user_active: false }, 'revoked', true],
    ['user deleted', { user_deleted: true }, 'revoked', true],
    ['tenant inactive', { tenant_active: false }, 'revoked', true],
    ['tenant deleted', { tenant_deleted: true }, 'revoked', true],
    ['tenant row gone', { tenant_found: null }, 'revoked', true],
    ['user moved to another tenant', { user_tenant_id: 20, tenant_found: 20 }, 'revoked', true],
    ['non-admin without tenant', { user_tenant_id: null, session_tenant_id: null }, 'revoked', true],
    ['past the maximum', { is_expired: true }, 'expired', true],
    ['idle', { is_idle: true }, 'idle', true],
  ])('%s → %s', (_, over, reason, ends) => {
    const v = ev(over);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe(reason);
    expect(Boolean(v.end)).toBe(ends);
  });
  it('role or tenant in the token ≠ the account → revoked (role_changed)', () => {
    expect(ev({ role: 'ADMIN' }).end).toMatchObject({ kind: 'revoked', endReason: 'role_changed' });
    expect(ev({}, { ...claims, tenantId: 20 }).reason).toBe('revoked');
    expect(ev({}, { ...claims, id: 5 }).reason).toBe('no_session');
  });
  it('the reasons the browser can receive are exactly the contract list (§8)', () => {
    expect(sessions.REVOKE_REASONS).toEqual(['ended', 'signed_out', 'expired', 'idle', 'revoked', 'no_session']);
    for (const k of ['signed_out', 'expired', 'idle', 'ended', 'revoked', 'reuse']) expect(sessions.REVOKE_REASONS).toContain(sessions.clientReason(k));
  });
  it('a live session passes', () => expect(ev({}).ok).toBe(true));
});

describe('database down → 503 auth_unavailable, fail closed, nobody signed out (§2a.2)', () => {
  beforeEach(() => { db.query.mockRejectedValue(dbDown()); });   // braces: a returned function would be a teardown
  it('API request', async () => {
    const r = await request(app).get('/probe').set('Authorization', `Bearer ${tok()}`);
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: expect.any(String), code: 'auth_unavailable' });
    expect(writes()).toHaveLength(0);                     // only the failed SELECT, never an UPDATE
  });
  it('refresh keeps the cookie (no Set-Cookie clearing it)', async () => {
    const rt = jwt.sign({ typ: 'refresh', sid: SID, rs: 'secret' }, config.jwt.refreshSecret, { expiresIn: '1h' });
    const r = await request(app).post('/auth/refresh').set('Cookie', `refresh_token=${rt}`);
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('auth_unavailable');
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(writes()).toHaveLength(0);
  });
  it('optional auth and media links are 503 too (never "anonymous with a token")', async () => {
    expect((await request(app).get('/opt').set('Authorization', `Bearer ${tok()}`)).status).toBe(503);
    const sig = signMediaAccess({ user: claims, resource: 'media', id: '7', purpose: 'stream' });
    expect((await request(app).get(`/media/7/stream?sig=${sig}`)).status).toBe(503);
  });
  it('socket: auth.unavailable with no payload, no rooms, not revoked, not disconnected', async () => {
    const s = fakeSocket();
    await authenticateSocket(s, tok());
    expect(s.sent).toEqual([['auth.unavailable', undefined]]);
    expect(joined(s)).toEqual([]);
    expect(s.disconnected).toBe(false);
  });
});

describe('API check (real service, stub rows)', () => {
  it('401 session_revoked with reason; a found-but-unusable session is ended and audited in one transaction', async () => {
    db.query.mockImplementation(async (sql) => {
      if (/FROM user_sessions s/.test(sql)) return { rows: [liveRow({ is_expired: true })] };
      if (/UPDATE user_sessions SET ended_at/.test(sql)) return { rows: [{ sid: SID, user_id: 4, tenant_id: 10 }] };
      return { rows: [] };
    });
    const r = await request(app).get('/probe').set('Authorization', `Bearer ${tok()}`);
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ error: expect.any(String), code: 'session_revoked', reason: 'expired' });
    const audit = db.query.mock.calls.find(([sql]) => /INSERT INTO audit_logs/.test(sql));
    expect(audit[1][1]).toBe('SESSION_EXPIRED');
  });
  it('a token without sid never reaches the database', async () => {
    const r = await request(app).get('/probe').set('Authorization', `Bearer ${tok({ id: 4, role: 'OPERATOR', tenantId: 10 })}`);
    expect(r.body).toMatchObject({ code: 'session_revoked', reason: 'no_session' });
    expect(db.query).not.toHaveBeenCalled();
  });
  it('HS256 only (HS512 / none refused before any lookup)', async () => {
    const hs512 = jwt.sign(claims, config.jwt.accessSecret, { algorithm: 'HS512' });
    expect((await request(app).get('/probe').set('Authorization', `Bearer ${hs512}`)).status).toBe(401);
    expect(db.query).not.toHaveBeenCalled();
  });
  it('live: req.user carries sid, X-Session-Expires-At is set; a GET does not touch, a write does when due', async () => {
    const row = liveRow({ touch_due: true });
    db.query.mockImplementation(async (sql) => (/FROM user_sessions s/.test(sql) ? { rows: [row] } : { rows: [] }));
    const r = await request(app).get('/probe').set('Authorization', `Bearer ${tok()}`);
    expect(r.status).toBe(200);
    expect(r.body.user).toMatchObject({ id: 4, role: 'OPERATOR', tenantId: 10, sid: SID });
    expect(r.headers['x-session-expires-at']).toBe(row.expires_at.toISOString());
    expect(writes()).toHaveLength(0);
    await request(app).get('/probe').set('Authorization', `Bearer ${tok()}`).set('X-User-Active', '1');
    expect(writes()).toHaveLength(1);
    await request(app).post('/probe').set('Authorization', `Bearer ${tok()}`);
    expect(writes()).toHaveLength(2);
    row.touch_due = false;
    await request(app).post('/probe').set('Authorization', `Bearer ${tok()}`);
    expect(writes()).toHaveLength(2);
  });
  it('optional auth: a revoked token means no user (not an error)', async () => {
    db.query.mockResolvedValue({ rows: [] });
    const r = await request(app).get('/opt').set('Authorization', `Bearer ${tok()}`);
    expect(r.status).toBe(200);
    expect(r.body.user).toBeNull();
  });
  it('media link without a sid, or of an ended session, is refused', async () => {
    db.query.mockImplementation(async (sql) => (/FROM user_sessions s/.test(sql)
      ? { rows: [liveRow({ ended_at: new Date(), end_kind: 'signed_out' })] } : { rows: [] }));
    const sig = signMediaAccess({ user: claims, resource: 'media', id: '7', purpose: 'stream' });
    expect((await request(app).get(`/media/7/stream?sig=${sig}`)).body).toMatchObject({ code: 'session_revoked', reason: 'signed_out' });
    const noSid = signMediaAccess({ user: { id: 4, role: 'OPERATOR', tenantId: 10 }, resource: 'media', id: '7', purpose: 'stream' });
    expect((await request(app).get(`/media/7/stream?sig=${noSid}`)).body).toMatchObject({ reason: 'no_session' });
  });
});

function fakeSocket(id = 'sock1') {
  const s = {
    id, rooms: new Set([id]), handlers: {}, sent: [], disconnected: false,
    join: (r) => s.rooms.add(r), leave: (r) => s.rooms.delete(r),
    emit: (e, d) => s.sent.push([e, d]), on: (e, h) => { s.handlers[e] = h; },
    disconnect: () => { s.disconnected = true; },
  };
  return s;
}
const joined = (s) => [...s.rooms].filter(r => r !== s.id).sort();

describe('Socket.IO — session room, revoke, generation counter (§2a.4)', () => {
  it('a live session joins its session:<sid> room', async () => {
    const LIVE = '44444444-2222-4333-8444-555555555555';   // never ended in this file (ended sids are remembered)
    db.query.mockResolvedValue({ rows: [liveRow({ sid: LIVE })] });
    const s = fakeSocket();
    await authenticateSocket(s, tok({ ...claims, sid: LIVE }));
    expect(joined(s)).toEqual(['authenticated', 'role:OPERATOR', `session:${LIVE}`, 'tenant:10', 'user:4']);
    clearSocketAuth(s);
  });
  it('an ended session: client:revoked { reason } then disconnect, no rooms', async () => {
    db.query.mockResolvedValue({ rows: [liveRow({ ended_at: new Date(), end_kind: 'revoked' })] });
    const s = fakeSocket();
    await authenticateSocket(s, tok());
    expect(s.sent).toEqual([['client:revoked', { reason: 'revoked' }]]);
    expect(s.disconnected).toBe(true);
    expect(joined(s)).toEqual([]);
  });
  it('a token no longer accepted keeps the existing auth.error "Invalid token"', async () => {
    const s = fakeSocket();
    await authenticateSocket(s, tok(claims, { expiresIn: -5 }));
    await authenticateSocket(s, jwt.sign(claims, config.jwt.accessSecret, { algorithm: 'HS512' }));
    expect(s.sent).toEqual([['auth.error', 'Invalid token'], ['auth.error', 'Invalid token']]);
  });
  it('an older check that finishes late never grants rooms after a deauthenticate or a newer authenticate', async () => {
    let release;
    db.query.mockImplementationOnce(() => new Promise((r) => { release = () => r({ rows: [liveRow()] }); }));
    const s = fakeSocket();
    const pending = authenticateSocket(s, tok());
    clearSocketAuth(s);                                   // deauthenticate / disconnect meanwhile
    release();
    await pending;
    expect(joined(s)).toEqual([]);
    expect(s.sent).toEqual([]);

    let releaseOld;
    db.query.mockImplementationOnce(() => new Promise((r) => { releaseOld = () => r({ rows: [liveRow()] }); }));
    db.query.mockImplementationOnce(async () => ({ rows: [liveRow({ ended_at: new Date(), end_kind: 'signed_out' })] }));
    const t = fakeSocket('sock2');
    const old = authenticateSocket(t, tok());
    await authenticateSocket(t, tok());                   // newer: session ended → revoked
    releaseOld();
    await old;                                            // older "live" answer is discarded
    expect(joined(t)).toEqual([]);
    expect(t.sent).toEqual([['client:revoked', { reason: 'signed_out' }]]);
  });
  it('race: the check passed, then the session ended before the socket joined → revoked, no live rooms', async () => {
    const RACE = '22222222-2222-4333-8444-555555555555';
    let release;
    db.query.mockImplementationOnce(() => new Promise((r) => { release = () => r({ rows: [liveRow({ sid: RACE })] }); }));
    const s = fakeSocket('race');
    const pending = authenticateSocket(s, tok({ ...claims, sid: RACE }));
    // the cut-off commits while the check is in flight: its disconnect finds no socket in session:<sid> yet
    sessions.notifySessionsEnded([{ sid: RACE, user_id: 4, tenant_id: 10 }], 'revoked');
    release();
    await pending;
    expect(joined(s)).toEqual([]);
    expect(s.sent).toEqual([['client:revoked', { reason: 'revoked' }]]);
    expect(s.disconnected).toBe(true);
    expect(s.authTimer).toBeNull();
  });
  it('the ended-session memory lasts one access-token lifetime, then forgets', () => {
    expect(accessTokenLifetimeMs('15m')).toBe(900_000);
    expect(accessTokenLifetimeMs('90')).toBe(90_000);
    expect(accessTokenLifetimeMs('2h')).toBe(7_200_000);
    expect(accessTokenLifetimeMs('nonsense')).toBe(900_000);
    const FORGET = '33333333-2222-4333-8444-555555555555';
    const t0 = Date.now();
    sessions.notifySessionsEnded([{ sid: FORGET }], 'idle');
    expect(recentlyEndedReason(FORGET, t0 + 1000)).toBe('idle');
    expect(recentlyEndedReason(FORGET, t0 + accessTokenLifetimeMs() + 1000)).toBeNull();
    expect(recentlyEndedReason(SID + 'x')).toBeNull();
  });
  it('ending a session after the commit disconnects exactly the sockets in its room', async () => {
    const io = initSocket(http.createServer());
    try {
      const a = fakeSocket('a'); const b = fakeSocket('b'); const c = fakeSocket('c');
      for (const s of [a, b, c]) io.sockets.sockets.set(s.id, s);
      io.sockets.adapter.rooms.set(`session:${SID}`, new Set(['a', 'b']));
      io.sockets.adapter.rooms.set('session:other', new Set(['c']));
      sessions.notifySessionsEnded([{ sid: SID, user_id: 4, tenant_id: 10 }], 'revoked');
      expect(a.sent).toEqual([['client:revoked', { reason: 'revoked' }]]);
      expect(b.disconnected && a.disconnected).toBe(true);
      expect(c.sent).toEqual([]);
      expect(c.disconnected).toBe(false);
      expect(revokeSocketSessions(['nobody'], 'ended', io)).toBe(0);
    } finally { io.close(); }
  });
});

describe('logout and refresh (stub rows)', () => {
  it('logout without any credential is 200 and clears the cookie with the same options', async () => {
    const r = await request(app).post('/auth/logout');
    expect(r.status).toBe(200);
    expect(String(r.headers['set-cookie'])).toMatch(/refresh_token=;.*HttpOnly.*SameSite=Strict/);
    expect(db.query).not.toHaveBeenCalled();
  });
  it('refresh 401s use the API body { error, code: session_revoked, reason }', async () => {
    expect((await request(app).post('/auth/refresh')).body).toEqual({ error: expect.any(String), code: 'session_revoked', reason: 'no_session' });
    const expired = jwt.sign({ typ: 'refresh', sid: SID, rs: 'x', exp: Math.floor(Date.now() / 1000) - 5 }, config.jwt.refreshSecret);
    expect((await request(app).post('/auth/refresh').set('Cookie', `refresh_token=${expired}`)).body.reason).toBe('expired');
    const hs512 = jwt.sign({ typ: 'refresh', sid: SID, rs: 'x' }, config.jwt.refreshSecret, { algorithm: 'HS512' });
    expect((await request(app).post('/auth/refresh').set('Cookie', `refresh_token=${hs512}`)).body.reason).toBe('no_session');
  });
  it('the next refresh secret is deterministic per (sid, salt, secret) and needs key + salt + old secret', () => {
    const salt = sessions.newRotationSalt();
    expect(salt).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(sessions.newRotationSalt()).not.toBe(salt);
    const next = sessions.nextRefreshSecret(SID, salt, 'a');
    expect(sessions.nextRefreshSecret(SID, salt, 'a')).toBe(next);
    expect(next).not.toBe('a');
    expect(sessions.nextRefreshSecret(SID, salt, 'b')).not.toBe(next);                     // other old secret
    expect(sessions.nextRefreshSecret(SID, sessions.newRotationSalt(), 'a')).not.toBe(next); // other salt (DB)
    // key alone + old cookie (the pre-review formula) is not enough
    const keyOnly = crypto.createHmac('sha256', String(config.jwt.refreshSecret)).update(`fs-enrs:refresh-rotate:v1:${SID}:a`).digest('base64url');
    expect(keyOnly).not.toBe(next);
    // other server key
    const keep = config.jwt.refreshSecret;
    try { config.jwt.refreshSecret = 'another-server-key-32-characters-x'; expect(sessions.nextRefreshSecret(SID, salt, 'a')).not.toBe(next); }
    finally { config.jwt.refreshSecret = keep; }
    expect(() => sessions.nextRefreshSecret(SID, null, 'a')).toThrow();
  });
  it('logout: a database error keeps the cookie (503) so the browser can retry', async () => {
    db.query.mockRejectedValue(dbDown());
    const rt = jwt.sign({ typ: 'refresh', sid: SID, rs: 'secret' }, config.jwt.refreshSecret, { expiresIn: '1h' });
    const r = await request(app).post('/auth/logout').set('Cookie', `refresh_token=${rt}`);
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('auth_unavailable');
    expect(r.headers['set-cookie']).toBeUndefined();
  });
});

describe('refresh limit — per session, not per address (behind nginx everyone shares one)', () => {
  const tokenFor = (sid, key = config.jwt.refreshSecret, opts = {}) => jwt.sign({ typ: 'refresh', sid, rs: 'x' }, key, opts);
  const cookieFor = (sid) => `refresh_token=${tokenFor(sid)}`;
  const keyOf = (token) => refreshLimitKey({ cookies: token === undefined ? {} : { refresh_token: token }, ip: '10.0.0.1' });
  it('the bucket is the sid of a cookie signed with the server key (also expired); forged or unreadable → the address', () => {
    expect(keyOf(tokenFor(SID))).toBe(`sid:${SID}`);
    expect(keyOf(tokenFor(SID, config.jwt.refreshSecret, { expiresIn: -10 }))).toBe(`sid:${SID}`);   // expired still names it
    // A cookie signed with another key must NOT land in the victim's bucket.
    expect(keyOf(tokenFor(SID, 'not-the-server-key-32-characters-x'))).toBe('ip:10.0.0.1');
    expect(keyOf(jwt.sign({ typ: 'refresh', sid: SID }, null, { algorithm: 'none' }))).toBe('ip:10.0.0.1');
    expect(keyOf('garbage')).toBe('ip:10.0.0.1');
    expect(keyOf(undefined)).toBe('ip:10.0.0.1');
    expect(keyOf(jwt.sign({ sid: "x' OR 1" }, config.jwt.refreshSecret))).toBe('ip:10.0.0.1');
  });
  it('forged cookies naming a victim\'s sid do not use up that session\'s limit', async () => {
    db.query.mockResolvedValue({ rows: [] });
    const victim = '77777777-2222-4333-8444-555555555555';
    await refreshLimiter.resetKey(`sid:${victim}`);
    const forged = `refresh_token=${tokenFor(victim, 'not-the-server-key-32-characters-x')}`;
    const r = await request(app).post('/auth/refresh').set('Cookie', forged);
    expect(r.headers['ratelimit-remaining']).toBeDefined();
    const real = await request(app).post('/auth/refresh').set('Cookie', cookieFor(victim));
    expect(real.headers['ratelimit-remaining']).toBe('29');   // first request in the victim's own bucket
  });
  it('30 per 5 min per session; the 31st is 429 { code: rate_limited }; another session on the same address is unaffected', async () => {
    db.query.mockResolvedValue({ rows: [] });
    const other = '99999999-2222-4333-8444-555555555555';
    for (const k of [`sid:${SID}`, `sid:${other}`]) await refreshLimiter.resetKey(k);
    for (let i = 0; i < 30; i++) expect((await request(app).post('/auth/refresh').set('Cookie', cookieFor(SID))).status).toBe(401);
    const limited = await request(app).post('/auth/refresh').set('Cookie', cookieFor(SID));
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ code: 'rate_limited' });
    expect((await request(app).post('/auth/refresh').set('Cookie', cookieFor(other))).status).toBe(401);   // not 429
  });
});

describe('deadlock retry (§2a.10)', () => {
  it('one retry on 40P01, then success; a second deadlock or any other error is not retried', async () => {
    vi.mocked(withTransaction).mockClear();
    const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });
    vi.mocked(withTransaction).mockRejectedValueOnce(deadlock());
    const fn = vi.fn(async () => 'done');
    expect(await sessions.withSessionLocks(fn)).toBe('done');
    expect(withTransaction).toHaveBeenCalledTimes(2);

    vi.mocked(withTransaction).mockClear();
    vi.mocked(withTransaction).mockRejectedValueOnce(deadlock()).mockRejectedValueOnce(deadlock());
    await expect(sessions.withSessionLocks(fn)).rejects.toMatchObject({ code: '40P01' });
    expect(withTransaction).toHaveBeenCalledTimes(2);

    vi.mocked(withTransaction).mockClear();
    vi.mocked(withTransaction).mockRejectedValueOnce(dbDown());
    await expect(sessions.withSessionLocks(fn)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(withTransaction).toHaveBeenCalledTimes(1);
  });
});

describe('lock order tenants → users → user_sessions, shared locks only (§2a.10)', () => {
  it('cut-offs lock users FOR SHARE before ending sessions; tenant / user edits use FOR NO KEY UPDATE', async () => {
    const seen = [];
    const tq = vi.fn(async (sql) => { seen.push(sql.replace(/\s+/g, ' ').trim()); return { rows: [] }; });
    await sessions.cutOffTenant(tq, { tenantId: 7, reason: 'tenant_disabled' });
    expect(seen[0]).toMatch(/^SELECT id FROM users WHERE tenant_id = \$1 ORDER BY id FOR SHARE$/);
    expect(seen[1]).toMatch(/^UPDATE user_sessions/);
    seen.length = 0;
    await sessions.lockUsers(tq, [3, 1]);
    await sessions.cutOffUser(tq, { userId: 3, reason: 'user_disabled' });
    expect(seen[0]).toMatch(/FROM users .*ORDER BY id FOR SHARE$/);
    expect(seen[1]).toMatch(/^UPDATE user_sessions/);
    // No plain FOR UPDATE on tenants / users: it would conflict with the FOR KEY SHARE taken by audit_logs and
    // user_sessions foreign-key inserts (sign-in, expiry job) and could deadlock against them.
    const fs = (await import('fs')).default;
    const src = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    for (const rel of ['../../controllers/tenantController.js', '../../routes/v1/users.js', '../../services/sessionService.js']) {
      expect(src(rel)).not.toMatch(/FOR UPDATE(?! OF)/);
    }
    expect(src('../../controllers/tenantController.js')).toMatch(/FROM tenants WHERE id = \$1 AND deleted_at IS NULL FOR NO KEY UPDATE/);
    expect(src('../../routes/v1/users.js')).toMatch(/FOR NO KEY UPDATE/);
  });
});

describe('TRUST_PROXY: validated, a bad value is ignored with a warning (never stops the start)', () => {
  it('accepts off, a hop count 1–5 and loopback / uniquelocal / linklocal lists only', async () => {
    const { parseTrustProxy } = await import('../../config/index.js');
    const w = [];
    for (const v of [undefined, '', '  ', 'off', 'OFF']) expect(parseTrustProxy(v, w)).toBeUndefined();
    expect(parseTrustProxy('1', w)).toBe(1);
    expect(parseTrustProxy(' 5 ', w)).toBe(5);
    expect(parseTrustProxy('loopback', w)).toBe('loopback');
    expect(parseTrustProxy('Loopback, uniquelocal,linklocal', w)).toBe('loopback,uniquelocal,linklocal');
    expect(w).toHaveLength(0);
    for (const v of ['true', '0', '6', '-1', '1.5', '10.0.0.0/8', 'loopback,10.0.0.1', 'loopback,', '*']) {
      expect(parseTrustProxy(v, w)).toBeUndefined();
    }
    expect(w).toHaveLength(9);
    expect(w[0]).toMatch(/^TRUST_PROXY="true" .*ignored/);
  });
  it('the config value is read from the environment; an invalid one is reported, not thrown', async () => {
    const keep = process.env.TRUST_PROXY;
    try {
      process.env.TRUST_PROXY = 'true';
      vi.resetModules();
      const bad = await import('../../config/index.js');
      expect(bad.config.trustProxy).toBeUndefined();
      expect(bad.configWarnings.some((m) => m.startsWith('TRUST_PROXY='))).toBe(true);
      process.env.TRUST_PROXY = '1';
      vi.resetModules();
      const ok = await import('../../config/index.js');
      expect(ok.config.trustProxy).toBe(1);
      expect(ok.configWarnings).toHaveLength(0);
    } finally {
      if (keep === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = keep;
      vi.resetModules();
    }
  });
});

describe('settings (D0d-2 / D0d-3): safe defaults and validation', () => {
  it('defaults: idle 30 min, maximum 12 h, live-emergency cap 120 min', () => {
    expect(config.sessions).toEqual({ idleMinutes: 30, maxHours: 12, liveEmergencyMinutes: 120 });
  });
  it('invalid or out-of-range values fall back to the default and are reported', async () => {
    vi.resetModules();
    const keep = { ...process.env };
    Object.assign(process.env, { SESSION_IDLE_MINUTES: '0', SESSION_MAX_HOURS: 'abc', SESSION_LIVE_EMERGENCY_MINUTES: '500' });
    try {
      const fresh = await import('../../config/index.js');
      expect(fresh.config.sessions).toEqual({ idleMinutes: 30, maxHours: 12, liveEmergencyMinutes: 120 });
      expect(fresh.configWarnings).toHaveLength(3);
      Object.assign(process.env, { SESSION_IDLE_MINUTES: '15', SESSION_MAX_HOURS: '8', SESSION_LIVE_EMERGENCY_MINUTES: '0' });
      vi.resetModules();
      const ok = await import('../../config/index.js');
      expect(ok.config.sessions).toEqual({ idleMinutes: 15, maxHours: 8, liveEmergencyMinutes: 0 });
      expect(ok.configWarnings).toHaveLength(0);
    } finally {
      for (const k of ['SESSION_IDLE_MINUTES', 'SESSION_MAX_HOURS', 'SESSION_LIVE_EMERGENCY_MINUTES']) {
        if (k in keep) process.env[k] = keep[k]; else delete process.env[k];
      }
    }
  });
});
