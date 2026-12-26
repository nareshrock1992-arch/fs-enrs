/**
 * 0d PR 2 — Active sessions API, against the REAL database and the REAL app (server.js).
 * Plan: FS-ENGINEERING/feature-briefs/enrs-0d-sessions-revocation.md §2 item 6, §2a, D0d-4.
 *
 * Covers: access matrix (SUPER_ADMIN all tenants / with a tenant selected, ADMIN own tenant only, foreign or Super
 * Admin sid → 404, other roles 403); item shape and no secret fields; end one (DB row, 401 on the ended token, socket
 * client:revoked, audit); end all of a user (keeps the caller's current session); own current session refused;
 * "my sessions" for any role; pagination and filters; malformed input → 400.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';

const socketIo = vi.hoisted(() => ({ io: null }));
vi.mock('../../services/socketService.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, initSocket: (httpServer) => (socketIo.io = actual.initSocket(httpServer)) };
});

import server from '../../../server.js';
import { query } from '../../db/pool.js';
import { onSessionsEnded } from '../../services/sessionService.js';
import { config } from '../../config/index.js';
import { loginLimiter, refreshLimiter } from '../../routes/v1/auth.js';
import { sessionEndLimiter } from '../../routes/v1/security.js';

const TS = Date.now();
const PW = 'Sess1on!Page';
let tenantA, tenantB, saId, sa2Id, adminA, opA, viewerA, adminB, opB, pwHash;
const allUsers = [];

const mail = (n) => `s0dp-${n}-${TS}@test.local`;
async function makeUser(name, role, tenantId) {
  const hash = pwHash ??= await bcrypt.hash(PW, 4);
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name) VALUES ($1,$2,$3,$4,true,$5) RETURNING id`,
    [mail(name), hash, role, tenantId, `Page ${name}`]);
  allUsers.push(u.id);
  return u.id;
}
async function signIn(name) {
  const res = await request(server).post('/api/v1/auth/login')
    .set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36')
    .send({ email: mail(name), password: PW });
  expect(res.status).toBe(200);
  return { token: res.body.token, sid: jwt.decode(res.body.token).sid };
}
const auth = (r, s) => r.set('Authorization', `Bearer ${s.token}`);
const list = (s, qs = '') => auth(request(server).get(`/api/v1/security/sessions${qs}`), s);
const endOne = (s, sid, qs = '') => auth(request(server).post(`/api/v1/security/sessions/${sid}/end${qs}`), s);
const endAll = (s, id, qs = '') => auth(request(server).post(`/api/v1/security/users/${id}/end-sessions${qs}`), s);
const mine = (s, qs = '') => auth(request(server).get(`/api/v1/auth/sessions${qs}`), s);
const endMine = (s, sid) => auth(request(server).post(`/api/v1/auth/sessions/${sid}/end`), s);
const me = (s) => auth(request(server).get('/api/v1/auth/me'), s);
const row = async (sid) => (await query(`SELECT * FROM user_sessions WHERE sid = $1`, [sid])).rows[0];
const audits = async (sid, action) => (await query(
  `SELECT * FROM audit_logs WHERE entity_type = 'user_session' AND entity_id = $1 AND action = $2 ORDER BY id`, [sid, action])).rows;
const sidsOf = (res) => res.body.items.map((i) => i.sid);
const ONLY_THIS_RUN = `&q=${encodeURIComponent(`-${TS}@test.local`)}`;

beforeAll(async () => {
  ({ rows: [{ id: tenantA }] } = await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`S0dP-A-${TS}`, `s0dpa-${TS}`]));
  ({ rows: [{ id: tenantB }] } = await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`S0dP-B-${TS}`, `s0dpb-${TS}`]));
  saId = await makeUser('sa', 'SUPER_ADMIN', null);
  sa2Id = await makeUser('sa2', 'SUPER_ADMIN', null);
  adminA = await makeUser('admin-a', 'ADMIN', tenantA);
  await makeUser('sup-a', 'SUPERVISOR', tenantA);
  opA = await makeUser('op-a', 'OPERATOR', tenantA);
  viewerA = await makeUser('viewer-a', 'VIEWER', tenantA);
  adminB = await makeUser('admin-b', 'ADMIN', tenantB);
  opB = await makeUser('op-b', 'OPERATOR', tenantB);
});

afterAll(async () => {
  await query(`DELETE FROM audit_logs WHERE user_id = ANY($1::int[]) OR tenant_id = ANY($2::int[])`, [allUsers, [tenantA, tenantB]]);
  await query(`DELETE FROM users WHERE id = ANY($1::int[])`, [allUsers]);   // sessions cascade
  await query(`DELETE FROM tenants WHERE id = ANY($1::int[])`, [[tenantA, tenantB]]);
});

beforeEach(async () => {
  for (const key of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) { await loginLimiter.resetKey(key); await refreshLimiter.resetKey(key); }
  for (const id of allUsers) await sessionEndLimiter.resetKey(`user:${id}`);
  // Every test starts without live sessions of this file's users.
  await query(`UPDATE user_sessions SET ended_at = now(), end_kind = 'signed_out', end_reason = 'test_reset'
                WHERE ended_at IS NULL AND user_id = ANY($1::int[])`, [allUsers]);
});

describe('access matrix', () => {
  it('SUPER_ADMIN (all tenants) sees every tenant and Super Admin sessions; ?tenant_id narrows to that tenant', async () => {
    const sa = await signIn('sa');
    const [a, b, sa2] = [await signIn('op-a'), await signIn('op-b'), await signIn('sa2')];
    const all = await list(sa, `?limit=200${ONLY_THIS_RUN}`);
    expect(all.status).toBe(200);
    expect(sidsOf(all)).toEqual(expect.arrayContaining([sa.sid, a.sid, b.sid, sa2.sid]));
    const onlyA = await list(sa, `?tenant_id=${tenantA}&limit=200${ONLY_THIS_RUN}`);
    expect(sidsOf(onlyA)).toContain(a.sid);
    expect(sidsOf(onlyA)).not.toContain(b.sid);
    expect(sidsOf(onlyA)).not.toContain(sa2.sid);
    expect(onlyA.body.items.every((i) => i.tenant?.id === tenantA)).toBe(true);
    expect((await list(sa, '?tenant_id=abc')).status).toBe(400);
  });

  it('ADMIN sees only its own tenant\'s users — never another tenant, never a Super Admin, also with a forged tenant_id', async () => {
    const admin = await signIn('admin-a');
    const [a, b, sa] = [await signIn('op-a'), await signIn('op-b'), await signIn('sa')];
    for (const qs of ['?limit=200', `?limit=200&tenant_id=${tenantB}`]) {
      const res = await list(admin, qs);
      expect(res.status).toBe(200);
      expect(sidsOf(res)).toEqual(expect.arrayContaining([admin.sid, a.sid]));
      expect(sidsOf(res)).not.toContain(b.sid);
      expect(sidsOf(res)).not.toContain(sa.sid);
      expect(res.body.items.every((i) => i.tenant?.id === tenantA && i.user.role !== 'SUPER_ADMIN')).toBe(true);
    }
    // the user filter cannot reach outside the tenant either
    expect((await list(admin, `?user_id=${opB}`)).body).toEqual({ items: [], total: 0 });
    expect((await list(admin, `?user_id=${saId}`)).body).toEqual({ items: [], total: 0 });
    // and the other tenant's admin sees none of tenant A
    const otherAdmin = await signIn('admin-b');
    const seen = await list(otherAdmin, '?limit=200');
    expect(sidsOf(seen)).toContain(otherAdmin.sid);
    expect(sidsOf(seen)).not.toContain(a.sid);
    expect(seen.body.items.every((i) => i.user.id === adminB || i.tenant?.id === tenantB)).toBe(true);
    expect((await endOne(otherAdmin, a.sid)).status).toBe(404);
    expect((await endAll(otherAdmin, opA)).status).toBe(404);
    expect((await row(a.sid)).ended_at).toBeNull();
  });

  it.each([['sup-a'], ['op-a'], ['viewer-a']])('%s gets 403 on every /security route', async (who) => {
    const s = await signIn(who);
    const other = await signIn('op-b');
    expect((await list(s)).status).toBe(403);
    expect((await endOne(s, other.sid)).status).toBe(403);
    expect((await endAll(s, opB)).status).toBe(403);
    expect((await row(other.sid)).ended_at).toBeNull();
  });

  it('no token → 401', async () => {
    expect((await request(server).get('/api/v1/security/sessions')).status).toBe(401);
    expect((await request(server).get('/api/v1/auth/sessions')).status).toBe(401);
  });
});

describe('item shape', () => {
  it('has the contract fields and never a hash, salt, user agent or token', async () => {
    const admin = await signIn('admin-a');
    const res = await list(admin, `?user_id=${adminA}`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    const [item] = res.body.items;
    expect(item).toEqual({
      sid: admin.sid, sidShort: admin.sid.slice(0, 8), current: true,
      user: { id: adminA, email: mail('admin-a'), fullName: 'Page admin-a', role: 'ADMIN' },
      tenant: { id: tenantA, name: `S0dP-A-${TS}` },
      ip: expect.any(String), browser: 'Chrome', os: 'Windows', device: 'desktop',
      createdAt: expect.any(String), lastActiveAt: expect.any(String), expiresAt: expect.any(String),
      status: 'live', endKind: null, endReason: null, endedAt: null, endedBy: null,
    });
    const r = await row(admin.sid);
    const text = JSON.stringify(res.body);
    for (const needle of ['refresh_hash', 'prev_refresh_hash', 'rotation_salt', 'user_agent', 'token', r.refresh_hash, r.rotation_salt]) {
      expect(text).not.toContain(needle);
    }
  });
});

describe('end one session', () => {
  let n = 0;
  function liveSocket(sid) {
    const nsp = socketIo.io.sockets;
    const id = `s0dp-fake-${TS}-${++n}`;
    const socket = {
      id, rooms: new Set([id, `session:${sid}`]),
      leave(room) { this.rooms.delete(room); nsp.adapter.del(id, room); },
      emit: vi.fn(), disconnect: vi.fn(),
    };
    nsp.sockets.set(id, socket);
    nsp.adapter.addAll(id, socket.rooms);
    return socket;
  }
  const sockets = [];
  afterAll(() => { for (const s of sockets) { socketIo.io?.sockets.sockets.delete(s.id); socketIo.io?.sockets.adapter.delAll(s.id); } });

  it('ADMIN ends a session of its tenant: row ended, token refused, socket revoked after the commit, audited', async () => {
    const admin = await signIn('admin-a');
    const victim = await signIn('op-a');
    const other = await signIn('op-a');
    const [k, ko] = [liveSocket(victim.sid), liveSocket(other.sid)];
    sockets.push(k, ko);
    const events = [];
    const off = onSessionsEnded((rows, reason) => events.push({ sids: rows.map((r) => r.sid), reason,
      committed: query(`SELECT ended_at FROM user_sessions WHERE sid = $1`, [victim.sid]).then((r) => r.rows[0].ended_at !== null) }));
    let res;
    try { res = await endOne(admin, victim.sid); } finally { off(); }
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ended: 1 });
    expect(events.map((e) => [e.sids, e.reason])).toEqual([[[victim.sid], 'ended']]);
    expect(await events[0].committed).toBe(true);
    expect(await row(victim.sid)).toMatchObject({ end_kind: 'ended', end_reason: 'ended_by_admin', ended_by: adminA });
    expect((await row(other.sid)).ended_at).toBeNull();
    const after = await me(victim);
    expect(after.status).toBe(401);
    expect(after.body).toMatchObject({ code: 'session_revoked', reason: 'ended' });
    expect((await me(other)).status).toBe(200);
    expect(k.emit).toHaveBeenCalledWith('client:revoked', { reason: 'ended' });
    expect(k.disconnect).toHaveBeenCalledWith(true);
    expect(ko.emit).not.toHaveBeenCalled();
    const [a] = await audits(victim.sid, 'SESSION_ENDED');
    expect(a).toMatchObject({ user_id: adminA, tenant_id: tenantA });
    expect(a.details).toEqual({ target_user_id: opA, kind: 'ended', reason: 'ended_by_admin', by: 'administrator' });
    // the list shows it as ended, by whom
    const recent = await list(admin, `?status=recent&user_id=${opA}`);
    const item = recent.body.items.find((i) => i.sid === victim.sid);
    expect(item).toMatchObject({ status: 'ended', endKind: 'ended', endReason: 'ended_by_admin',
      endedBy: { id: adminA, fullName: 'Page admin-a' } });
    expect(item.endedAt).toEqual(expect.any(String));
    // a second end → 409
    expect((await endOne(admin, victim.sid)).status).toBe(409);
  });

  it('ADMIN: a foreign-tenant, a Super Admin or an unknown sid is 404 (never 403) and nothing changes', async () => {
    const admin = await signIn('admin-a');
    const b = await signIn('op-b');
    const sa = await signIn('sa');
    for (const sid of [b.sid, sa.sid, '00000000-0000-4000-8000-000000000000']) {
      const res = await endOne(admin, sid);
      expect(res.status).toBe(404);
    }
    expect((await endOne(admin, b.sid, `?tenant_id=${tenantB}`)).status).toBe(404);   // forged tenant ignored
    expect((await row(b.sid)).ended_at).toBeNull();
    expect((await row(sa.sid)).ended_at).toBeNull();
  });

  it('SUPER_ADMIN ends sessions of any tenant and of another Super Admin; with a tenant selected, others are 404', async () => {
    const sa = await signIn('sa');
    const b = await signIn('op-b');
    const a = await signIn('op-a');
    const sa2 = await signIn('sa2');
    expect((await endOne(sa, b.sid, `?tenant_id=${tenantA}`)).status).toBe(404);
    expect((await row(b.sid)).ended_at).toBeNull();
    expect((await endOne(sa, a.sid, `?tenant_id=${tenantA}`)).status).toBe(200);
    expect((await endOne(sa, b.sid)).status).toBe(200);
    expect((await endOne(sa, sa2.sid)).status).toBe(200);
    expect((await row(sa2.sid)).end_kind).toBe('ended');
    const [audit] = await audits(sa2.sid, 'SESSION_ENDED');
    expect(audit).toMatchObject({ user_id: saId, tenant_id: null });
    // a tenant admin sees a Super Admin as "Platform administrator"
    const admin = await signIn('admin-a');
    const item = (await list(admin, `?status=recent&user_id=${opA}`)).body.items.find((i) => i.sid === a.sid);
    expect(item.endedBy).toEqual({ id: null, fullName: 'Platform administrator' });
  });

  it('the caller\'s own current session is refused with use_sign_out; a malformed sid is 400', async () => {
    const admin = await signIn('admin-a');
    const res = await endOne(admin, admin.sid.toUpperCase());
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('use_sign_out');
    expect((await row(admin.sid)).ended_at).toBeNull();
    expect((await endOne(admin, 'not-a-uuid')).status).toBe(400);
    expect((await endOne(admin, `${admin.sid}' OR 1=1`)).status).toBe(400);
  });
});

describe('end all sessions of a user', () => {
  it('ADMIN ends every live session of a tenant user (one audit row) → { ended: n }', async () => {
    const admin = await signIn('admin-a');
    const s1 = await signIn('op-a');
    const s2 = await signIn('op-a');
    const res = await endAll(admin, opA);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ended: 2 });
    for (const s of [s1, s2]) {
      expect(await row(s.sid)).toMatchObject({ end_kind: 'ended', end_reason: 'ended_by_admin', ended_by: adminA });
      expect((await me(s)).body).toMatchObject({ code: 'session_revoked', reason: 'ended' });
    }
    expect((await me(admin)).status).toBe(200);
    const { rows } = await query(
      `SELECT * FROM audit_logs WHERE action = 'SESSIONS_ENDED_ALL' AND user_id = $1 AND (details->>'target_user_id')::int = $2`, [adminA, opA]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenant_id: tenantA });
    expect(rows[0].details).toMatchObject({ reason: 'ended_by_admin', count: 2, by: 'administrator' });
    expect((await endAll(admin, opA)).body).toEqual({ ended: 0 });
  });

  it('ending your own sessions keeps the session making the request', async () => {
    const admin = await signIn('admin-a');
    const other = await signIn('admin-a');
    expect((await endAll(admin, adminA)).body).toEqual({ ended: 1 });
    expect((await row(other.sid)).ended_at).not.toBeNull();
    expect((await row(admin.sid)).ended_at).toBeNull();
  });

  it('ADMIN: another tenant\'s user or a Super Admin is 404; SUPER_ADMIN reaches every tenant; bad id 400', async () => {
    const admin = await signIn('admin-a');
    const b = await signIn('op-b');
    const sa2 = await signIn('sa2');
    expect((await endAll(admin, opB)).status).toBe(404);
    expect((await endAll(admin, saId)).status).toBe(404);
    expect((await endAll(admin, 999999999)).status).toBe(404);
    expect((await endAll(admin, 'abc')).status).toBe(400);
    expect((await row(b.sid)).ended_at).toBeNull();
    const sa = await signIn('sa');
    expect((await endAll(sa, opB, `?tenant_id=${tenantA}`)).status).toBe(404);
    expect((await endAll(sa, opB)).body).toEqual({ ended: 1 });
    expect((await endAll(sa, sa2Id)).body).toEqual({ ended: 1 });
    expect((await row(sa2.sid)).ended_at).not.toBeNull();
  });
});

describe('sessions past their maximum or idle limit, not yet marked by the job, count as ended', () => {
  const expire = (sid) => query(`UPDATE user_sessions SET expires_at = now() - interval '1 minute' WHERE sid = $1`, [sid]);
  const idle = (sid) => query(
    `UPDATE user_sessions SET last_active_at = now() - make_interval(mins => $2::int) WHERE sid = $1`,
    [sid, config.sessions.idleMinutes + 5]);
  const endOthers = (s) => auth(request(server).post('/api/v1/auth/sessions/end-others'), s);

  it('single-session routes answer 409 already_ended and leave the row to the job', async () => {
    const admin = await signIn('admin-a');
    const [e, i] = [await signIn('op-a'), await signIn('op-a')];
    await expire(e.sid);
    await idle(i.sid);
    for (const s of [e, i]) {
      const res = await endOne(admin, s.sid);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('already_ended');
      expect((await row(s.sid)).ended_at).toBeNull();
      expect(await audits(s.sid, 'SESSION_ENDED')).toHaveLength(0);
    }
    const cur = await signIn('viewer-a');
    const [oe, oi] = [await signIn('viewer-a'), await signIn('viewer-a')];
    await expire(oe.sid);
    await idle(oi.sid);
    for (const s of [oe, oi]) expect((await endMine(cur, s.sid)).body.code).toBe('already_ended');
    // the list shows them as ended, as the job will mark them
    const recent = (await list(admin, `?user_id=${opA}&status=recent&limit=200`)).body.items;
    expect(recent.find((x) => x.sid === e.sid)).toMatchObject({ status: 'ended', endKind: 'expired', endReason: 'max_lifetime' });
    expect(recent.find((x) => x.sid === i.sid)).toMatchObject({ status: 'ended', endKind: 'idle', endReason: 'idle_timeout' });
    expect(sidsOf(await list(admin, `?user_id=${opA}`))).toEqual([]);
  });

  it('bulk routes do not end or count them', async () => {
    const admin = await signIn('admin-a');
    const [live, e, i] = [await signIn('op-a'), await signIn('op-a'), await signIn('op-a')];
    await expire(e.sid);
    await idle(i.sid);
    expect((await endAll(admin, opA)).body).toEqual({ ended: 1 });
    expect((await row(live.sid)).end_kind).toBe('ended');
    for (const s of [e, i]) expect((await row(s.sid)).ended_at).toBeNull();
    const { rows: [a] } = await query(
      `SELECT details FROM audit_logs WHERE action = 'SESSIONS_ENDED_ALL' AND user_id = $1 AND (details->>'target_user_id')::int = $2
        ORDER BY id DESC LIMIT 1`, [adminA, opA]);
    expect(a.details.count).toBe(1);

    const cur = await signIn('viewer-a');
    const [ol, oe, oi] = [await signIn('viewer-a'), await signIn('viewer-a'), await signIn('viewer-a')];
    await expire(oe.sid);
    await idle(oi.sid);
    expect((await endOthers(cur)).body).toEqual({ ended: 1 });
    expect((await row(ol.sid)).end_kind).toBe('signed_out');
    for (const s of [oe, oi]) expect((await row(s.sid)).ended_at).toBeNull();
  });
});

describe('end all: a tenant admin ends only sessions of its own tenant', () => {
  it('a live session recorded under another tenant (moved user) is left alone; the audit tenant matches', async () => {
    const admin = await signIn('admin-a');
    const own = await signIn('op-a');
    const foreign = await signIn('op-a');
    await query(`UPDATE user_sessions SET tenant_id = $2 WHERE sid = $1`, [foreign.sid, tenantB]);
    expect((await endAll(admin, opA)).body).toEqual({ ended: 1 });
    expect((await row(own.sid)).end_kind).toBe('ended');
    expect((await row(foreign.sid)).ended_at).toBeNull();
    const { rows } = await query(
      `SELECT tenant_id, details FROM audit_logs WHERE action = 'SESSIONS_ENDED_ALL' AND user_id = $1
         AND (details->>'target_user_id')::int = $2 ORDER BY id DESC LIMIT 1`, [adminA, opA]);
    expect(rows[0]).toMatchObject({ tenant_id: tenantA, details: { count: 1 } });
    // the Super Admin (all tenants) reaches it; its audit row carries that session's tenant
    const sa = await signIn('sa');
    expect((await endAll(sa, opA)).body).toEqual({ ended: 1 });
    expect((await row(foreign.sid)).end_kind).toBe('ended');
    const { rows: [b] } = await query(
      `SELECT tenant_id FROM audit_logs WHERE action = 'SESSIONS_ENDED_ALL' AND user_id = $1
         AND (details->>'target_user_id')::int = $2 ORDER BY id DESC LIMIT 1`, [saId, opA]);
    expect(b.tenant_id).toBe(tenantB);
  });
});

describe('end limiter', () => {
  it('60 end actions per 5 minutes per administrator, then 429 rate_limited', async () => {
    const admin = await signIn('admin-a');
    const unknown = '00000000-0000-4000-8000-000000000000';
    for (let k = 0; k < 60; k += 1) expect((await endOne(admin, unknown)).status).toBe(404);
    const res = await endOne(admin, unknown);
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('rate_limited');
    expect((await endAll(admin, opA)).status).toBe(429);   // one bucket per user for every end route
    expect((await list(admin)).status).toBe(200);           // reading is not limited by it
    await sessionEndLimiter.resetKey(`user:${adminA}`);
  });
});

describe('pagination and filters', () => {
  it('limit / offset / total, live vs recent (7 days), user and text filters, bad input 400', async () => {
    const admin = await signIn('admin-a');
    const s = [await signIn('op-a'), await signIn('op-a'), await signIn('op-a')];
    const p1 = await list(admin, `?user_id=${opA}&limit=2`);
    const p2 = await list(admin, `?user_id=${opA}&limit=2&offset=2`);
    expect(p1.body.total).toBe(3);
    expect(p1.body.items).toHaveLength(2);
    expect(p2.body.items).toHaveLength(1);
    expect(new Set([...sidsOf(p1), ...sidsOf(p2)])).toEqual(new Set(s.map((x) => x.sid)));

    await endOne(admin, s[0].sid);
    // s[1] ended more than 7 days ago: in neither list.
    await query(`UPDATE user_sessions SET ended_at = now() - interval '8 days', end_kind = 'ended' WHERE sid = $1`, [s[1].sid]);
    const live = await list(admin, `?user_id=${opA}`);
    expect(sidsOf(live)).toEqual([s[2].sid]);
    const recent = await list(admin, `?user_id=${opA}&status=recent&limit=200`);
    expect(sidsOf(recent)).toContain(s[0].sid);
    expect(sidsOf(recent)).not.toContain(s[1].sid);
    expect(recent.body.items[0].status).toBe('live');   // live first

    const x = await signIn('op-a');
    await query(`UPDATE user_sessions SET expires_at = now() - interval '1 minute' WHERE sid = $1`, [x.sid]);
    expect(sidsOf(await list(admin, `?user_id=${opA}`))).not.toContain(x.sid);
    const exp = (await list(admin, `?user_id=${opA}&status=recent&limit=200`)).body.items.find((i) => i.sid === x.sid);
    expect(exp).toMatchObject({ status: 'ended', endKind: 'expired', endReason: 'max_lifetime', endedBy: null });

    const v = await signIn('viewer-a');
    const byText = await list(admin, `?q=${encodeURIComponent('VIEWER-a-')}&limit=200`);
    expect(sidsOf(byText)).toEqual([v.sid]);
    expect(sidsOf(await list(admin, `?q=${encodeURIComponent('page viewer')}`))).toEqual([v.sid]);   // full name
    const pct = await list(admin, `?q=%25`);
    expect(pct.status).toBe(200);
    expect(pct.body.total).toBe(0);   // % is matched literally

    for (const qs of ['?status=all', '?limit=0', '?limit=201', '?offset=-1', '?user_id=abc', `?q=${'x'.repeat(121)}`]) {
      expect((await list(admin, qs)).status).toBe(400);
    }
  });
});

describe('my sessions (/auth/sessions, any role)', () => {
  it('lists only the caller\'s sessions; ends another own session; own current refused; someone else\'s → 404', async () => {
    const cur = await signIn('viewer-a');
    const other = await signIn('viewer-a');
    const stranger = await signIn('op-a');
    const res = await mine(cur);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.items.every((i) => i.user.id === viewerA)).toBe(true);
    expect(res.body.items.find((i) => i.sid === cur.sid).current).toBe(true);
    expect(res.body.items.find((i) => i.sid === other.sid).current).toBe(false);
    // user_id / q / tenant_id cannot widen it
    expect((await mine(cur, `?user_id=${opA}&tenant_id=${tenantB}`)).body.total).toBe(2);

    expect((await endMine(cur, cur.sid)).body.code).toBe('use_sign_out');
    expect((await endMine(cur, stranger.sid)).status).toBe(404);
    expect((await row(stranger.sid)).ended_at).toBeNull();
    expect((await endMine(cur, 'nope')).status).toBe(400);

    const done = await endMine(cur, other.sid);
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ ended: 1 });
    expect(await row(other.sid)).toMatchObject({ end_kind: 'signed_out', end_reason: 'ended_by_user', ended_by: viewerA });
    expect((await me(other)).body).toMatchObject({ code: 'session_revoked', reason: 'signed_out' });
    expect((await me(cur)).status).toBe(200);
    const [a] = await audits(other.sid, 'SESSION_ENDED');
    expect(a).toMatchObject({ user_id: viewerA, tenant_id: tenantA });
    expect(a.details).toMatchObject({ by: 'self', reason: 'ended_by_user' });
    expect((await endMine(cur, other.sid)).status).toBe(409);
    const hist = await mine(cur, '?status=recent');
    expect(hist.body.items.find((i) => i.sid === other.sid)).toMatchObject({
      status: 'ended', endedBy: { id: viewerA, fullName: 'Page viewer-a' } });
  });

  it('end-others ends every other own session (not the current one, not other users), audited, sockets after commit', async () => {
    const cur = await signIn('op-a');
    const o1 = await signIn('op-a');
    const o2 = await signIn('op-a');
    const bystander = await signIn('viewer-a');
    const events = [];
    const off = onSessionsEnded((rows, reason) => events.push({ sids: rows.map((r) => r.sid), reason,
      committed: query(`SELECT count(*)::int AS n FROM user_sessions WHERE sid = ANY($1::uuid[]) AND ended_at IS NOT NULL`,
        [rows.map((r) => r.sid)]).then((r) => r.rows[0].n === rows.length) }));
    let res;
    try { res = await auth(request(server).post('/api/v1/auth/sessions/end-others'), cur); } finally { off(); }
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ended: 2 });
    expect(events).toHaveLength(1);
    expect(new Set(events[0].sids)).toEqual(new Set([o1.sid, o2.sid]));
    expect(events[0].reason).toBe('signed_out');
    expect(await events[0].committed).toBe(true);
    for (const s of [o1, o2]) {
      expect(await row(s.sid)).toMatchObject({ end_kind: 'signed_out', end_reason: 'signed_out_other_devices', ended_by: opA });
      expect((await me(s)).body).toMatchObject({ code: 'session_revoked', reason: 'signed_out' });
    }
    expect((await me(cur)).status).toBe(200);
    expect((await me(bystander)).status).toBe(200);
    const { rows } = await query(
      `SELECT * FROM audit_logs WHERE action = 'SESSIONS_ENDED_ALL' AND user_id = $1 AND details->>'reason' = 'signed_out_other_devices'`, [opA]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenant_id: tenantA, entity_type: 'user_session', entity_id: null });
    expect(rows[0].details).toEqual({ target_user_id: opA, reason: 'signed_out_other_devices', count: 2, by: 'self' });
    // nothing left → { ended: 0 }, no further audit row; per-sid end of an ended one → 409
    expect((await auth(request(server).post('/api/v1/auth/sessions/end-others'), cur)).body).toEqual({ ended: 0 });
    expect((await query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'SESSIONS_ENDED_ALL' AND user_id = $1
      AND details->>'reason' = 'signed_out_other_devices'`, [opA])).rows[0].n).toBe(1);
    expect((await endMine(cur, o1.sid)).body.code).toBe('already_ended');
    // a Super Admin (no tenant) works the same; unauthenticated → 401
    const sa = await signIn('sa');
    await signIn('sa');
    expect((await auth(request(server).post('/api/v1/auth/sessions/end-others'), sa)).body).toEqual({ ended: 1 });
    expect((await request(server).post('/api/v1/auth/sessions/end-others')).status).toBe(401);
  });
});
