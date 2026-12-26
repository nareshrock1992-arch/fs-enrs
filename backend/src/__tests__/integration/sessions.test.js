/**
 * 0d PR 1 — tracked sessions and revocation, against the REAL database and the REAL app (server.js).
 * Plan: FS-ENGINEERING/feature-briefs/enrs-0d-sessions-revocation.md (§2, §2a, §8 contract).
 *
 * Covers: sign-in row + audit, sid in both tokens, hashed secret; every revoke reason; rotation, 30 s grace,
 * re-use after the grace, parallel refreshes; logout with an expired access token / with only a bearer; each
 * cut-off; role mismatch; activity header; D0d-3 on / off / cap; media link after the session ends; jobs are
 * idempotent; migration 061 clears the old hash; no token or secret in responses, logs or audit rows.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { readFileSync } from 'fs';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';

// The real socket service, with the Socket.IO server that server.js creates captured, so the cut-off tests can place
// sockets in a session room and see the real revokeSocketSessions path disconnect them.
const socketIo = vi.hoisted(() => ({ io: null }));
vi.mock('../../services/socketService.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, initSocket: (httpServer) => (socketIo.io = actual.initSocket(httpServer)) };
});

import server from '../../../server.js';
import { query, pool } from '../../db/pool.js';
import { config } from '../../config/index.js';
import { signMediaAccess } from '../../middleware/mediaAccess.js';
import { expireSessions, purgeEndedSessions, sha256, nextRefreshSecret, REFRESH_GRACE_SEC, onSessionsEnded } from '../../services/sessionService.js';
import { loginLimiter, refreshLimiter } from '../../routes/v1/auth.js';

const TS = Date.now();
const PW = 'Sess1on!Test';
let tenantA, tenantB, orgA, ensCfgA, saId, adminA, opA, viewerA, userB, pwHash;

const mail = (n) => `s0d-${n}-${TS}@test.local`;
async function makeUser(name, role, tenantId) {
  const hash = pwHash ??= await bcrypt.hash(PW, 4);
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name) VALUES ($1,$2,$3,$4,true,'0d test') RETURNING id`,
    [mail(name), hash, role, tenantId]);
  return u.id;
}
const cookieOf = (res) => (res.headers['set-cookie'] || []).map(c => c.split(';')[0]).find(c => c.startsWith('refresh_token=')) ?? null;
const rawCookie = (res) => (res.headers['set-cookie'] || []).find(c => c.startsWith('refresh_token=')) ?? '';
async function signIn(name, agent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36') {
  const res = await request(server).post('/api/v1/auth/login').set('User-Agent', agent).send({ email: mail(name), password: PW });
  expect(res.status).toBe(200);
  return { token: res.body.token, cookie: cookieOf(res), sid: jwt.decode(res.body.token).sid, res };
}
const get = (path, token, headers = {}) => request(server).get(path).set({ Authorization: `Bearer ${token}`, ...headers });
const me = (s, headers) => get('/api/v1/auth/me', s.token, headers);
const refresh = (cookie) => request(server).post('/api/v1/auth/refresh').set('Cookie', cookie);
const session = async (sid) => (await query(`SELECT * FROM user_sessions WHERE sid = $1`, [sid])).rows[0];
const audits = async (sid, action) => (await query(
  `SELECT * FROM audit_logs WHERE entity_type = 'user_session' AND entity_id = $1 AND ($2::text IS NULL OR action = $2) ORDER BY id`,
  [sid, action ?? null])).rows;
const expectRevoked = (res, reason) => {
  expect(res.status).toBe(401);
  expect(res.body).toMatchObject({ code: 'session_revoked', reason });
};
const asSA = async () => (await signIn('sa')).token;

beforeAll(async () => {
  ({ rows: [{ id: tenantA }] } = await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`S0d-A-${TS}`, `s0da-${TS}`]));
  ({ rows: [{ id: tenantB }] } = await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`S0d-B-${TS}`, `s0db-${TS}`]));
  ({ rows: [{ id: orgA }] } = await query(`INSERT INTO organizations (name, tenant_id) VALUES ($1,$2) RETURNING id`, [`S0d-OrgA-${TS}`, tenantA]));
  ({ rows: [{ id: ensCfgA }] } = await query(
    `INSERT INTO ens_configurations (name, tenant_id, organization_id, is_active, max_concurrent_calls, max_attempts, retry_interval_sec)
     VALUES ($1,$2,$3,true,5,1,30) RETURNING id`, [`S0d-ENS-${TS}`, tenantA, orgA]));
  saId = await makeUser('sa', 'SUPER_ADMIN', null);
  adminA = await makeUser('admin-a', 'ADMIN', tenantA);
  opA = await makeUser('op-a', 'OPERATOR', tenantA);
  viewerA = await makeUser('viewer-a', 'VIEWER', tenantA);
  userB = await makeUser('op-b', 'OPERATOR', tenantB);
});

afterAll(async () => {
  await query(`DELETE FROM ens_campaigns WHERE ens_configuration_id = $1`, [ensCfgA]);
  await query(`DELETE FROM ens_configurations WHERE id = $1`, [ensCfgA]);
  await query(`DELETE FROM audit_logs WHERE user_id = ANY($1::int[]) OR tenant_id = ANY($2::int[])`,
    [[saId, adminA, opA, viewerA, userB], [tenantA, tenantB]]);
  await query(`DELETE FROM users WHERE id = ANY($1::int[])`, [[saId, adminA, opA, viewerA, userB]]);   // sessions cascade
  await query(`DELETE FROM organizations WHERE id = $1`, [orgA]);
  await query(`DELETE FROM tenants WHERE id = ANY($1::int[])`, [[tenantA, tenantB]]);
});

beforeEach(async () => {
  // This file signs in far more often than the 10-per-15-min login limit allows one address; reset it per test.
  for (const key of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) { await loginLimiter.resetKey(key); await refreshLimiter.resetKey(key); }
  // Every test starts with clean accounts: active, original roles and tenants, tenants active.
  await query(`UPDATE tenants SET is_active = true, deleted_at = NULL WHERE id = ANY($1::int[])`, [[tenantA, tenantB]]);
  await query(`UPDATE users SET is_active = true, deleted_at = NULL, role = 'OPERATOR', tenant_id = $2 WHERE id = $1`, [opA, tenantA]);
  await query(`UPDATE users SET is_active = true, deleted_at = NULL, role = 'VIEWER', tenant_id = $2 WHERE id = $1`, [viewerA, tenantA]);
  await query(`UPDATE users SET is_active = true, deleted_at = NULL, role = 'OPERATOR', tenant_id = $2 WHERE id = $1`, [userB, tenantB]);
  await query(`UPDATE users SET password_hash = $2 WHERE id = ANY($1::int[])`, [[saId, adminA, opA, viewerA, userB], pwHash]);
  await query(`DELETE FROM ens_campaigns WHERE ens_configuration_id = $1`, [ensCfgA]);
  config.sessions.liveEmergencyMinutes = 120;
});

describe('sign-in', () => {
  it('creates one session row + SIGN_IN audit; both tokens name it; only the SHA-256 of the secret is stored', async () => {
    const s = await signIn('op-a');
    const claims = jwt.decode(s.token);
    expect(claims).toMatchObject({ id: opA, role: 'OPERATOR', tenantId: tenantA });
    expect(s.sid).toMatch(/^[0-9a-f-]{36}$/);
    const rt = jwt.decode(s.cookie.slice('refresh_token='.length));
    expect(rt).toMatchObject({ typ: 'refresh', sid: s.sid });
    const row = await session(s.sid);
    expect(row).toMatchObject({ user_id: opA, tenant_id: tenantA, ended_at: null, browser: 'Chrome', os: 'Windows', device: 'desktop' });
    expect(row.refresh_hash).toBe(sha256(rt.rs));
    expect(JSON.stringify(row)).not.toContain(rt.rs);
    // session maximum 12 h; the cookie lives exactly as long, SameSite strict, httpOnly
    const hours = (new Date(row.expires_at) - new Date(row.created_at)) / 3600e3;
    expect(hours).toBeCloseTo(config.sessions.maxHours, 2);
    expect(rawCookie(s.res)).toMatch(/HttpOnly/);
    expect(rawCookie(s.res)).toMatch(/SameSite=Strict/);
    const maxAge = Number(/Max-Age=(\d+)/.exec(rawCookie(s.res))[1]);
    expect(Math.abs(maxAge - config.sessions.maxHours * 3600)).toBeLessThan(5);
    expect(s.res.headers['x-session-expires-at']).toBe(new Date(row.expires_at).toISOString());
    expect(await audits(s.sid, 'SIGN_IN')).toHaveLength(1);
    expect((await audits(s.sid, 'SIGN_IN'))[0]).toMatchObject({ user_id: opA, tenant_id: tenantA });
  });

  it('two devices = two sessions, side by side', async () => {
    const a = await signIn('op-a');
    const b = await signIn('op-a');
    expect(a.sid).not.toBe(b.sid);
    expect((await me(a)).status).toBe(200);
    expect((await me(b)).status).toBe(200);
  });

  it('failed sign-ins are audited (validated e-mail only, ≤120 chars); unknown e-mails without a tenant', async () => {
    const unknown = `s0d-nobody-${TS}@test.local`;
    await request(server).post('/api/v1/auth/login').send({ email: unknown, password: 'x' });
    await request(server).post('/api/v1/auth/login').send({ email: mail('op-a'), password: 'wrong-password' });
    await request(server).post('/api/v1/auth/login').send({ email: 'not-an-email', password: 'x' });   // 400, not audited
    const { rows } = await query(
      `SELECT user_id, tenant_id, details FROM audit_logs WHERE action = 'SIGN_IN_FAILED' AND (details->>'email') IN ($1,$2,'not-an-email') ORDER BY id`,
      [unknown, mail('op-a')]);
    expect(rows).toEqual([
      { user_id: null, tenant_id: null, details: { email: unknown, failure_reason: 'unknown_account' } },
      { user_id: opA, tenant_id: tenantA, details: { email: mail('op-a'), failure_reason: 'wrong_password' } },
    ]);
  });

  it('a tenant admin reading the audit sees failed sign-ins of its tenant but never the reason', async () => {
    await request(server).post('/api/v1/auth/login').send({ email: mail('viewer-a'), password: 'wrong-password' });
    const admin = await signIn('admin-a');
    const r = await get('/api/v1/audit?action=SIGN_IN_FAILED&limit=100', admin.token);
    expect(r.status).toBe(200);
    const text = JSON.stringify(r.body);
    expect(text).toContain(mail('viewer-a'));
    expect(text).not.toContain('failure_reason');
    expect(text).not.toContain('wrong_password');
  });
});

describe('per-request check — every reason (§8)', () => {
  it('a live session passes and carries X-Session-Expires-At', async () => {
    const s = await signIn('op-a');
    const r = await me(s);
    expect(r.status).toBe(200);
    expect(r.headers['x-session-expires-at']).toBe(new Date((await session(s.sid)).expires_at).toISOString());
  });
  it('no_session: a token without sid (pre-0d) or with an unknown sid', async () => {
    const old = jwt.sign({ id: opA, email: mail('op-a'), role: 'OPERATOR', tenantId: tenantA }, config.jwt.accessSecret, { expiresIn: '15m' });
    expectRevoked(await get('/api/v1/auth/me', old), 'no_session');
    const ghost = jwt.sign({ id: opA, role: 'OPERATOR', tenantId: tenantA, sid: '00000000-0000-4000-8000-000000000000' }, config.jwt.accessSecret, { expiresIn: '15m' });
    expectRevoked(await get('/api/v1/auth/me', ghost), 'no_session');
    const notUuid = jwt.sign({ id: opA, role: 'OPERATOR', tenantId: tenantA, sid: "x' OR 1=1" }, config.jwt.accessSecret, { expiresIn: '15m' });
    expectRevoked(await get('/api/v1/auth/me', notUuid), 'no_session');
  });
  it('signed_out: signed out on that device', async () => {
    const s = await signIn('op-a');
    await request(server).post('/api/v1/auth/logout').set('Cookie', s.cookie);
    expectRevoked(await me(s), 'signed_out');
  });
  it('expired: past the maximum (and the row is ended + audited once)', async () => {
    const s = await signIn('op-a');
    await query(`UPDATE user_sessions SET expires_at = now() - interval '1 second' WHERE sid = $1`, [s.sid]);
    expectRevoked(await me(s), 'expired');
    expectRevoked(await me(s), 'expired');
    expect(await session(s.sid)).toMatchObject({ end_kind: 'expired', end_reason: 'max_lifetime' });
    expect(await audits(s.sid, 'SESSION_EXPIRED')).toHaveLength(1);
  });
  it('idle: no real activity for the idle limit', async () => {
    const s = await signIn('op-a');
    await query(`UPDATE user_sessions SET last_active_at = now() - make_interval(mins => $2::int + 1) WHERE sid = $1`, [s.sid, config.sessions.idleMinutes]);
    expectRevoked(await me(s), 'idle');
    expect(await session(s.sid)).toMatchObject({ end_kind: 'idle', end_reason: 'idle_timeout' });
  });
  it('revoked: user disabled or deleted directly in the database, tenant switched off or deleted', async () => {
    for (const [sqlText, param] of [
      [`UPDATE users SET is_active = false WHERE id = $1`, opA],
      [`UPDATE users SET deleted_at = now() WHERE id = $1`, opA],
      [`UPDATE tenants SET is_active = false WHERE id = $1`, tenantA],
      [`UPDATE tenants SET deleted_at = now() WHERE id = $1`, tenantA],
    ]) {
      await query(`UPDATE tenants SET is_active = true, deleted_at = NULL WHERE id = $1`, [tenantA]);
      await query(`UPDATE users SET is_active = true, deleted_at = NULL WHERE id = $1`, [opA]);
      const s = await signIn('op-a');
      await query(sqlText, [param]);
      expectRevoked(await me(s), 'revoked');
      expect((await session(s.sid)).end_kind).toBe('revoked');
    }
  });
  it('role or tenant in the token ≠ the account now (changed without a cut-off) → revoked', async () => {
    const s = await signIn('op-a');
    await query(`UPDATE users SET role = 'ADMIN' WHERE id = $1`, [opA]);
    expectRevoked(await me(s), 'revoked');
    expect(await session(s.sid)).toMatchObject({ end_kind: 'revoked', end_reason: 'role_changed' });
    await query(`UPDATE users SET role = 'OPERATOR' WHERE id = $1`, [opA]);
    const t = await signIn('op-a');
    await query(`UPDATE users SET tenant_id = $2 WHERE id = $1`, [opA, tenantB]);
    expectRevoked(await me(t), 'revoked');
    expect(await session(t.sid)).toMatchObject({ end_reason: 'tenant_changed' });
  });
  it('HS256 only: the same claims signed HS512 with the same secret are refused', async () => {
    const s = await signIn('op-a');
    const hs512 = jwt.sign(jwt.decode(s.token), config.jwt.accessSecret, { algorithm: 'HS512' });
    expect((await get('/api/v1/auth/me', hs512)).status).toBe(401);
  });
  it('legacy ?token= is session-checked too', async () => {
    const s = await signIn('op-a');
    await request(server).post('/api/v1/auth/logout').set('Cookie', s.cookie);
    const r = await request(server).get(`/api/v1/media-library/999999/stream?token=${s.token}`);
    expectRevoked(r, 'signed_out');
  });
});

describe('activity (idle counts real activity only)', () => {
  const back = (sid, secs) => query(`UPDATE user_sessions SET last_active_at = now() - make_interval(secs => $2::int) WHERE sid = $1`, [sid, secs]);
  const last = async (sid) => new Date((await session(sid)).last_active_at).getTime();
  it('a polling GET does not move last_active_at; X-User-Active: 1 or a write does, at most once a minute', async () => {
    const s = await signIn('op-a');
    await back(s.sid, 120);
    const t0 = await last(s.sid);
    await me(s);
    expect(await last(s.sid)).toBe(t0);
    await me(s, { 'X-User-Active': '1' });
    const t1 = await last(s.sid);
    expect(t1).toBeGreaterThan(t0 + 100_000);
    await back(s.sid, 30);
    const t2 = await last(s.sid);
    await me(s, { 'X-User-Active': '1' });                 // within the minute: unchanged
    expect(await last(s.sid)).toBe(t2);
    await back(s.sid, 90);
    const t3 = await last(s.sid);
    await request(server).post('/api/v1/auth/change-password').set('Authorization', `Bearer ${s.token}`).send({});   // a write (400)
    expect(await last(s.sid)).toBeGreaterThan(t3);
  });
});

describe('D0d-3 — live emergency, decided on the server', () => {
  const idleFor = (sid, mins) => query(`UPDATE user_sessions SET last_active_at = now() - make_interval(mins => $2::int) WHERE sid = $1`, [sid, mins]);
  const liveCampaign = (status = 'running') => query(
    `INSERT INTO ens_campaigns (ens_configuration_id, organization_id, triggered_via, total_destinations, queued_count, status,
       message_text, max_concurrent, calls_per_second, retry_count, retry_interval_sec, max_attempts, retry_failed_only,
       adaptive_throttling, campaign_priority, campaign_timeout_min)
     VALUES ($1,$2,'UI',0,0,$3,'0d live',5,1,1,30,1,false,false,5,60)`, [ensCfgA, orgA, status]);

  it('on: an idle session of a tenant with a live ENS campaign is kept, audited ONCE', async () => {
    await liveCampaign('running');
    const s = await signIn('op-a');
    await idleFor(s.sid, config.sessions.idleMinutes + 5);
    expect((await me(s)).status).toBe(200);
    expect((await me(s)).status).toBe(200);
    expect((await session(s.sid)).live_exception_at).not.toBeNull();
    expect(await audits(s.sid, 'SESSION_KEPT_LIVE_EMERGENCY')).toHaveLength(1);
    await expireSessions();                                 // the job keeps it too
    expect((await session(s.sid)).ended_at).toBeNull();
  });
  it('cap: never more than 2 h after the last real activity', async () => {
    await liveCampaign('paused');
    const s = await signIn('op-a');
    await idleFor(s.sid, 121);
    expectRevoked(await me(s), 'idle');
  });
  it('never past the maximum', async () => {
    await liveCampaign('queued');
    const s = await signIn('op-a');
    await query(`UPDATE user_sessions SET last_active_at = now() - interval '40 minutes', expires_at = now() - interval '1 second' WHERE sid = $1`, [s.sid]);
    expectRevoked(await me(s), 'expired');
  });
  it('off: no live emergency (finished campaign, other tenant), or the setting is 0 → idle sign-out', async () => {
    await liveCampaign('completed');
    const s = await signIn('op-a');
    await idleFor(s.sid, config.sessions.idleMinutes + 5);
    expectRevoked(await me(s), 'idle');
    await liveCampaign('running');
    const b = await signIn('op-b');                          // tenant B has no live emergency
    await idleFor(b.sid, config.sessions.idleMinutes + 5);
    expectRevoked(await me(b), 'idle');
    config.sessions.liveEmergencyMinutes = 0;
    const t = await signIn('op-a');
    await idleFor(t.sid, config.sessions.idleMinutes + 5);
    expectRevoked(await me(t), 'idle');
  });
});

describe('refresh — rotation, grace, re-use (§2a.1)', () => {
  it('rotates: new secret, new cookie; the access token keeps the sid; X-Session-Expires-At set', async () => {
    const s = await signIn('op-a');
    const r = await refresh(s.cookie);
    expect(r.status).toBe(200);
    const next = cookieOf(r);
    expect(next).not.toBe(s.cookie);
    expect(jwt.decode(r.body.token).sid).toBe(s.sid);
    const row = await session(s.sid);
    expect(row.refresh_hash).toBe(sha256(jwt.decode(next.split('=')[1]).rs));
    expect(row.prev_refresh_hash).toBe(sha256(jwt.decode(s.cookie.split('=')[1]).rs));
    expect(r.headers['x-session-expires-at']).toBe(new Date(row.expires_at).toISOString());
    expect(rawCookie(r)).toMatch(/SameSite=Strict/);
    expect((await refresh(next)).status).toBe(200);
  });
  it('parallel refreshes with one cookie all succeed and get the SAME new secret', async () => {
    const s = await signIn('op-a');
    const results = await Promise.all(Array.from({ length: 5 }, () => refresh(s.cookie)));
    expect(results.map(r => r.status)).toEqual([200, 200, 200, 200, 200]);
    const secrets = new Set(results.map(r => jwt.decode(cookieOf(r).split('=')[1]).rs));
    expect(secrets.size).toBe(1);
    expect((await session(s.sid)).ended_at).toBeNull();
  });
  it('the previous secret within the grace window → the same new pair; after it → re-use: session ended + audited', async () => {
    const s = await signIn('op-a');
    const first = await refresh(s.cookie);
    const again = await refresh(s.cookie);                 // a slow second tab, inside 30 s
    expect(again.status).toBe(200);
    expect(jwt.decode(cookieOf(again).split('=')[1]).rs).toBe(jwt.decode(cookieOf(first).split('=')[1]).rs);
    await query(`UPDATE user_sessions SET rotated_at = now() - make_interval(secs => $2::int + 1) WHERE sid = $1`, [s.sid, REFRESH_GRACE_SEC]);
    const stolen = await refresh(s.cookie);
    expectRevoked(stolen, 'revoked');
    expect(await session(s.sid)).toMatchObject({ end_kind: 'reuse', end_reason: 'refresh_reuse' });
    expect(await audits(s.sid, 'REFRESH_REUSE_DETECTED')).toHaveLength(1);
    expectRevoked(await refresh(cookieOf(first)), 'revoked');    // the legitimate copy is ended too
    expectRevoked(await me({ token: first.body.token }), 'revoked');
  });
  it('an old secret two rotations back is re-use, also inside the grace window', async () => {
    const s = await signIn('op-a');
    const r1 = await refresh(s.cookie);
    await refresh(cookieOf(r1));
    expectRevoked(await refresh(s.cookie), 'revoked');
  });
  it('pre-0d cookie, missing cookie, ended / expired / idle session → 401 session_revoked with its reason', async () => {
    const legacy = jwt.sign({ userId: opA }, config.jwt.refreshSecret, { expiresIn: '1h' });
    expectRevoked(await refresh(`refresh_token=${legacy}`), 'no_session');
    expectRevoked(await request(server).post('/api/v1/auth/refresh'), 'no_session');
    const s = await signIn('op-a');
    await query(`UPDATE user_sessions SET last_active_at = now() - interval '1 day' WHERE sid = $1`, [s.sid]);
    expectRevoked(await refresh(s.cookie), 'idle');
    expectRevoked(await refresh(s.cookie), 'idle');
    const t = await signIn('op-a');
    await query(`UPDATE user_sessions SET expires_at = now() WHERE sid = $1`, [t.sid]);
    expectRevoked(await refresh(t.cookie), 'expired');
  });
  it('refresh is rate-limited per session (30 per 5 min), not per address', async () => {
    const s = await signIn('op-a');
    const r = await refresh(s.cookie);
    expect(r.headers['ratelimit-limit']).toBe('30');              // its own limiter (the global one is 300)
    expect(r.headers['ratelimit-remaining']).toBe('29');
    const t = await signIn('op-a');                              // same address, other session: own bucket
    expect((await refresh(t.cookie)).headers['ratelimit-remaining']).toBe('29');
  });
  it('the next secret depends on the session salt kept only in the database', async () => {
    const a = await signIn('op-a');
    const b = await signIn('op-a');
    const [ra, rb] = [await session(a.sid), await session(b.sid)];
    expect(ra.rotation_salt).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(ra.rotation_salt).not.toBe(rb.rotation_salt);
    const old = jwt.decode(a.cookie.split('=')[1]).rs;
    const r = await refresh(a.cookie);
    const next = jwt.decode(cookieOf(r).split('=')[1]).rs;
    expect(next).toBe(nextRefreshSecret(a.sid, ra.rotation_salt, old));
    expect(next).not.toBe(nextRefreshSecret(a.sid, rb.rotation_salt, old));
    expect(JSON.stringify(r.body) + rawCookie(r)).not.toContain(ra.rotation_salt);
  });
});

describe('logout ends only this device', () => {
  it('with the refresh cookie and an EXPIRED access token', async () => {
    const a = await signIn('op-a');
    const b = await signIn('op-a');
    const expired = jwt.sign({ ...jwt.decode(a.token), exp: Math.floor(Date.now() / 1000) - 60 }, config.jwt.accessSecret);
    const r = await request(server).post('/api/v1/auth/logout').set('Cookie', a.cookie).set('Authorization', `Bearer ${expired}`);
    expect(r.status).toBe(200);
    expect(rawCookie(r)).toMatch(/refresh_token=;/);
    expect(rawCookie(r)).toMatch(/SameSite=Strict/);
    expect(await session(a.sid)).toMatchObject({ end_kind: 'signed_out', ended_by: opA });
    expect(await audits(a.sid, 'SIGN_OUT')).toHaveLength(1);
    expect((await me(b)).status).toBe(200);                       // the other device keeps working
    expect((await request(server).post('/api/v1/auth/logout').set('Cookie', a.cookie)).status).toBe(200);   // idempotent
    expect(await audits(a.sid, 'SIGN_OUT')).toHaveLength(1);
  });
  it('with only a valid access token (no cookie)', async () => {
    const a = await signIn('op-a');
    expect((await request(server).post('/api/v1/auth/logout').set('Authorization', `Bearer ${a.token}`)).status).toBe(200);
    expect((await session(a.sid)).end_kind).toBe('signed_out');
  });
  it('a forged cookie (right sid, wrong secret) ends nothing', async () => {
    const a = await signIn('op-a');
    const forged = jwt.sign({ typ: 'refresh', sid: a.sid, rs: 'guess' }, config.jwt.refreshSecret, { expiresIn: '1h' });
    await request(server).post('/api/v1/auth/logout').set('Cookie', `refresh_token=${forged}`);
    expect((await session(a.sid)).ended_at).toBeNull();
  });
});

describe('cut-offs — effective at once', () => {
  const put = (token, id, body) => request(server).put(`/api/v1/users/${id}`).set('Authorization', `Bearer ${token}`).send(body);
  it.each([
    ['disable', { is_active: false }, 'user_disabled'],
    ['admin password reset', { password: 'Res3t!Password' }, 'password_reset'],
    ['role change', { role: 'SUPERVISOR' }, 'role_changed'],
  ])('%s by a tenant admin ends every session of the user (+ audit), other users untouched', async (_, body, reason) => {
    const admin = await signIn('admin-a');
    const v1 = await signIn('viewer-a');
    const v2 = await signIn('viewer-a');
    const other = await signIn('op-a');
    expect((await put(admin.token, viewerA, body)).status).toBe(200);
    expectRevoked(await me(v1), 'revoked');
    expectRevoked(await me(v2), 'revoked');
    expect((await me(other)).status).toBe(200);
    expect(await session(v1.sid)).toMatchObject({ end_kind: 'revoked', end_reason: reason, ended_by: adminA });
    const { rows } = await query(`SELECT * FROM audit_logs WHERE action = 'SESSIONS_ENDED_ALL' AND details->>'target_user_id' = $1 ORDER BY id DESC LIMIT 1`, [String(viewerA)]);
    expect(rows[0]).toMatchObject({ user_id: adminA, tenant_id: tenantA });
    expect(rows[0].details).toMatchObject({ reason, count: 2, by: 'administrator' });
  });
  it('a name-only edit ends nothing', async () => {
    const admin = await signIn('admin-a');
    const v = await signIn('viewer-a');
    expect((await put(admin.token, viewerA, { full_name: 'Renamed Viewer' })).status).toBe(200);
    expect((await me(v)).status).toBe(200);
  });
  it('tenant change by the Super Admin', async () => {
    const sa = await asSA();
    const o = await signIn('op-a');
    expect((await put(sa, opA, { tenant_id: tenantB })).status).toBe(200);
    expectRevoked(await me(o), 'revoked');
    expect((await session(o.sid)).end_reason).toBe('tenant_changed');
  });
  it('delete', async () => {
    const admin = await signIn('admin-a');
    const v = await signIn('viewer-a');
    expect((await request(server).delete(`/api/v1/users/${viewerA}`).set('Authorization', `Bearer ${admin.token}`)).status).toBe(204);
    expectRevoked(await me(v), 'revoked');
    expect((await session(v.sid)).end_reason).toBe('user_deleted');
  });
  it('own password change ends the OTHER sessions, this one keeps working', async () => {
    const here = await signIn('op-a');
    const there = await signIn('op-a');
    const r = await request(server).post('/api/v1/auth/change-password').set('Authorization', `Bearer ${here.token}`)
      .send({ currentPassword: PW, newPassword: 'N3w!Password1' });
    expect(r.status).toBe(200);
    expect((await me(here)).status).toBe(200);
    expectRevoked(await me(there), 'revoked');
    expect((await session(there.sid)).end_reason).toBe('password_changed');
  });
  it('tenant switched off: every session of the tenant ends; other tenants untouched; Super Admin keeps working', async () => {
    const sa = await signIn('sa');
    const o = await signIn('op-a');
    const v = await signIn('viewer-a');
    const b = await signIn('op-b');
    const r = await request(server).patch(`/api/v1/tenants/${tenantA}`).set('Authorization', `Bearer ${sa.token}`).send({ is_active: false });
    expect(r.status).toBe(200);
    expectRevoked(await me(o), 'revoked');
    expectRevoked(await me(v), 'revoked');
    expect((await me(b)).status).toBe(200);
    expect((await me(sa)).status).toBe(200);
    expect((await session(o.sid)).end_reason).toBe('tenant_disabled');
    // switching it on again does not bring sessions back
    await request(server).patch(`/api/v1/tenants/${tenantA}`).set('Authorization', `Bearer ${sa.token}`).send({ is_active: true });
    expectRevoked(await me(o), 'revoked');
  });
  it('a refused edit (other tenant) ends nobody', async () => {
    const admin = await signIn('admin-a');
    const b = await signIn('op-b');
    expect((await put(admin.token, userB, { is_active: false })).status).toBe(404);
    expect((await me(b)).status).toBe(200);
  });
});

describe('cut-offs disconnect live sockets, after the commit (§2a.4)', () => {
  const put = (token, id, body) => request(server).put(`/api/v1/users/${id}`).set('Authorization', `Bearer ${token}`).send(body);
  let n = 0;
  // A server-side socket of the real Socket.IO server, in the session room (as authenticateSocket leaves it).
  function liveSocket(sid) {
    const nsp = socketIo.io.sockets;
    const id = `s0d-fake-${TS}-${++n}`;
    const socket = {
      id, rooms: new Set([id, `session:${sid}`]),
      leave(room) { this.rooms.delete(room); nsp.adapter.del(id, room); },
      emit: vi.fn(), disconnect: vi.fn(),
    };
    nsp.sockets.set(id, socket);
    nsp.adapter.addAll(id, socket.rooms);
    return socket;
  }
  // Records each end event and, from ANOTHER connection, whether the ended rows are already committed then.
  async function watchEnds(run) {
    const events = [];
    const off = onSessionsEnded((rows, reason) => {
      const sids = rows.map(r => r.sid);
      events.push({ sids, reason, committed: query(
        `SELECT count(*)::int AS n FROM user_sessions WHERE sid = ANY($1::uuid[]) AND ended_at IS NOT NULL`, [sids])
        .then(r => r.rows[0].n === sids.length) });
    });
    try { await run(); } finally { off(); }
    for (const e of events) e.committed = await e.committed;
    return events;
  }
  const sockets = [];
  afterAll(() => { for (const s of sockets) { socketIo.io?.sockets.sockets.delete(s.id); socketIo.io?.sockets.adapter.delAll(s.id); } });

  it.each([
    ['disable a user', 'viewer-a', async (admin) => put(admin.token, viewerA, { is_active: false }), 200],
    ['delete a user', 'viewer-a', async (admin) => request(server).delete(`/api/v1/users/${viewerA}`).set('Authorization', `Bearer ${admin.token}`), 204],
    ['admin password reset', 'viewer-a', async (admin) => put(admin.token, viewerA, { password: 'Res3t!Password' }), 200],
    ['role change', 'viewer-a', async (admin) => put(admin.token, viewerA, { role: 'SUPERVISOR' }), 200],
    ['tenant change', 'op-a', async (_, sa) => put(sa.token, opA, { tenant_id: tenantB }), 200],
    ['tenant switched off', 'op-a', async (_, sa) => request(server).patch(`/api/v1/tenants/${tenantA}`).set('Authorization', `Bearer ${sa.token}`).send({ is_active: false }), 200],
  ])('%s: the user\'s sids are announced after the commit and their sockets get client:revoked + disconnect', async (_, who, act, status) => {
    expect(socketIo.io).toBeTruthy();
    const admin = await signIn('admin-a');
    const sa = await signIn('sa');
    const s1 = await signIn(who);
    const s2 = await signIn(who);
    const bystander = await signIn('op-b');
    const [k1, k2, kb] = [liveSocket(s1.sid), liveSocket(s2.sid), liveSocket(bystander.sid)];
    sockets.push(k1, k2, kb);
    let res;
    const events = await watchEnds(async () => { res = await act(admin, sa); });
    expect(res.status).toBe(status);
    const announced = events.flatMap(e => e.sids);
    expect(announced).toEqual(expect.arrayContaining([s1.sid, s2.sid]));
    expect(announced).not.toContain(bystander.sid);
    expect(events.every(e => e.committed && e.reason === 'revoked')).toBe(true);
    for (const k of [k1, k2]) {
      expect(k.emit).toHaveBeenCalledWith('client:revoked', { reason: 'revoked' });
      expect(k.disconnect).toHaveBeenCalledWith(true);
      expect([...k.rooms]).toEqual([k.id]);
    }
    expect(kb.emit).not.toHaveBeenCalled();
    expect(kb.disconnect).not.toHaveBeenCalled();
  });
});

describe('start-up wiring (static: start() is not exported and needs a real listen)', () => {
  it('server.js start() starts the session jobs; shutdown stops them', () => {
    const src = readFileSync(new URL('../../../server.js', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('async function start()'));
    expect(body.indexOf('async function start()')).toBe(0);
    const start = body.slice(0, body.search(/\n}\r?\n/));
    expect(start).toMatch(/\n\s*startSessionJobs\(\);/);
    expect(src).toMatch(/\n\s*stopSessionJobs\(\);/);
  });
});

describe('media links (D0d-6)', () => {
  it('carry the sid and are refused once the session ends', async () => {
    const s = await signIn('op-a');
    const sig = signMediaAccess({ user: { id: opA, role: 'OPERATOR', tenantId: tenantA, sid: s.sid }, resource: 'media', id: '999999', purpose: 'stream' });
    const before = await request(server).get(`/api/v1/media-library/999999/stream?sig=${sig}`);
    expect(before.status).not.toBe(401);                    // passes the guard (404: no such file)
    await request(server).post('/api/v1/auth/logout').set('Cookie', s.cookie);
    expectRevoked(await request(server).get(`/api/v1/media-library/999999/stream?sig=${sig}`), 'signed_out');
    const noSid = signMediaAccess({ user: { id: opA, role: 'OPERATOR', tenantId: tenantA }, resource: 'media', id: '999999', purpose: 'stream' });
    expectRevoked(await request(server).get(`/api/v1/media-library/999999/stream?sig=${noSid}`), 'no_session');
  });
  it('the link issued by the API names the caller\'s session', async () => {
    const s = await signIn('op-a');
    const { rows: [m] } = await query(
      `INSERT INTO media_files (type, name, path_or_uri, size_bytes, category, tenant_id) VALUES ('PROMPT',$1,'/nonexistent/x.wav',1,'general',$2) RETURNING id`,
      [`s0d-${TS}.wav`, tenantA]);
    try {
      const r = await get(`/api/v1/media-library/${m.id}/access`, s.token);
      expect(r.status).toBe(200);
      expect(jwt.decode(r.body.sig).sid).toBe(s.sid);
    } finally {
      await query(`DELETE FROM media_files WHERE id = $1`, [m.id]);
    }
  });
});

describe('jobs', () => {
  it('expire: marks expired and idle sessions (audited), idempotent; purge removes history older than 90 days', async () => {
    const e = await signIn('op-a');
    const i = await signIn('op-a');
    const live = await signIn('op-a');
    await query(`UPDATE user_sessions SET expires_at = now() - interval '1 minute' WHERE sid = $1`, [e.sid]);
    await query(`UPDATE user_sessions SET last_active_at = now() - interval '2 hours' WHERE sid = $1`, [i.sid]);
    expect(await expireSessions()).toBeGreaterThanOrEqual(2);
    expect(await session(e.sid)).toMatchObject({ end_kind: 'expired', end_reason: 'max_lifetime' });
    expect(await session(i.sid)).toMatchObject({ end_kind: 'idle', end_reason: 'idle_timeout' });
    expect((await session(live.sid)).ended_at).toBeNull();
    expect(await audits(e.sid, 'SESSION_EXPIRED')).toHaveLength(1);
    expect(await expireSessions()).toBe(0);
    expect(await audits(e.sid, 'SESSION_EXPIRED')).toHaveLength(1);

    await query(`UPDATE user_sessions SET ended_at = now() - interval '91 days' WHERE sid = $1`, [e.sid]);
    expect(await purgeEndedSessions()).toBeGreaterThanOrEqual(1);
    expect(await session(e.sid)).toBeUndefined();
    expect(await session(i.sid)).toBeDefined();             // ended today: kept
    expect(await purgeEndedSessions()).toBe(0);
  });
});

describe('migration 061', () => {
  it('clears users.refresh_token_hash and is idempotent', async () => {
    await query(`UPDATE users SET refresh_token_hash = 'legacy-bcrypt-hash' WHERE id = $1`, [opA]);
    const sql = readFileSync(new URL('../../db/migrations/061_user_sessions.sql', import.meta.url), 'utf8');
    const client = await pool.connect();
    try { await client.query(sql); await client.query(sql); } finally { client.release(); }
    expect((await query(`SELECT refresh_token_hash FROM users WHERE id = $1`, [opA])).rows[0].refresh_token_hash).toBeNull();
    const { rows } = await query(`SELECT indexname FROM pg_indexes WHERE tablename = 'user_sessions' ORDER BY 1`);
    expect(rows.map(r => r.indexname)).toEqual(expect.arrayContaining([
      'idx_user_sessions_user_live', 'idx_user_sessions_tenant_live', 'idx_user_sessions_expiry_live',
      'idx_user_sessions_idle_live', 'idx_user_sessions_ended']));
  });
});

describe('no token or secret in any response, log or audit row', () => {
  it('a full sign-in → refresh → re-use → logout cycle', async () => {
    const out = [];
    const spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation((c) => { out.push(String(c)); return true; }),
      vi.spyOn(process.stderr, 'write').mockImplementation((c) => { out.push(String(c)); return true; }),
      ...['log', 'warn', 'error', 'info'].map(m => vi.spyOn(console, m).mockImplementation((...a) => { out.push(a.join(' ')); })),
    ];
    let s, r1, bodies = [];
    try {
      s = await signIn('op-a');
      r1 = await refresh(s.cookie);
      await query(`UPDATE user_sessions SET rotated_at = now() - interval '1 minute' WHERE sid = $1`, [s.sid]);
      const reuse = await refresh(s.cookie);
      const lo = await request(server).post('/api/v1/auth/logout').set('Cookie', cookieOf(r1));
      bodies = [s.res.body, r1.body, reuse.body, lo.body].map(b => JSON.stringify(b));
    } finally { spies.forEach(sp => sp.mockRestore()); }
    const secrets = [s.cookie, cookieOf(r1)].map(c => jwt.decode(c.split('=')[1]).rs);
    const refreshTokens = [s.cookie, cookieOf(r1)].map(c => c.split('=')[1]);
    const { rows } = await query(`SELECT details::text AS d, user_agent, http_path FROM audit_logs WHERE entity_id = $1 OR (details->>'target_user_id') = $2`, [s.sid, String(opA)]);
    const auditText = rows.map(r => `${r.d} ${r.user_agent} ${r.http_path}`).join('\n');
    const logText = out.join('\n');
    for (const secret of [...secrets, ...refreshTokens, ...secrets.map(sha256), s.token, r1.body.token]) {
      expect(auditText).not.toContain(secret);
      expect(logText).not.toContain(secret);
    }
    for (const secret of [...secrets, ...refreshTokens, ...secrets.map(sha256)]) {
      for (const b of bodies) expect(b).not.toContain(secret);
    }
  });
});
