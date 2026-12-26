// ── 0d PR 2: Active sessions (Security → Active sessions, and "My sessions") ──────────────────────────────────
//
// Plan: FS-ENGINEERING/feature-briefs/enrs-0d-sessions-revocation.md §2 item 6, §2a, D0d-4 (owner-approved 2026-12-26).
//
// Who sees what:
//   SUPER_ADMIN  every session of every tenant, and Super Admin sessions; ?tenant_id= narrows to one tenant (then
//                Super Admin sessions, which have no tenant, are not part of it).
//   ADMIN        sessions of its own tenant's users only — never a Super Admin's, never another tenant's. A session
//                outside that scope is "not found" (404), never 403, so its existence is not revealed.
//   Other roles  403 on /security/*; everyone may list and end their OWN other sessions via /auth/sessions.
// The caller's own current session is never ended here: 400 { code: 'use_sign_out' } (Sign out ends it).
//
// Ending reuses PR 1's path: one transaction, lock order users → user_sessions (withSessionLocks retries once on a
// deadlock), audit rows in the same transaction, notifySessionsEnded AFTER the commit so live sockets get
// client:revoked and are disconnected.
// Never returned: refresh_hash, prev_refresh_hash, rotation_salt, user_agent, tokens. The SELECT names every column.

import { z } from 'zod';
import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { effectiveTenantId } from '../middleware/tenantScope.js';
import {
  endSessions, writeSessionAudit, auditEndedByUser, lockUsers, withSessionLocks, notifySessionsEnded, isSid,
  liveEmergencySql,
} from '../services/sessionService.js';

export const RECENT_DAYS = 7;                // status=recent: live, plus ended in the last 7 days
const ADMIN_END_REASON = 'ended_by_admin';
const SELF_END_REASON  = 'ended_by_user';
const OTHERS_END_REASON = 'signed_out_other_devices';
const PLATFORM_ADMIN   = 'Platform administrator';

const USE_SIGN_OUT = Object.freeze({
  error: 'This is the session you are using now. Use Sign out to end it.', code: 'use_sign_out',
});
const NOT_FOUND     = Object.freeze({ error: 'Session not found' });
const ALREADY_ENDED = Object.freeze({ error: 'This session has already ended', code: 'already_ended' });

// Empty query values ("?user_id=") count as absent.
const opt = (schema) => z.preprocess((v) => (v === '' ? undefined : v), schema.optional());
const ListQuery = z.object({
  status:  opt(z.enum(['live', 'recent'])),
  user_id: opt(z.coerce.number().int().positive().max(2147483647)),
  q:       opt(z.string().trim().max(120)),
  limit:   opt(z.coerce.number().int().min(1).max(200)),
  offset:  opt(z.coerce.number().int().min(0).max(1_000_000)),
});
const UserIdParam = z.coerce.number().int().positive().max(2147483647);

// Malformed query → 400 in the shape of middleware/validate.js validateQuery (answered here, not thrown, so a typo in
// a filter is not logged as an unhandled error).
function parseList(req, res) {
  const r = ListQuery.safeParse(req.query);
  if (r.success) return r.data;
  res.status(400).json({
    error: 'Invalid query parameters',
    issues: r.error.errors.map((e) => ({ path: e.path.join('.'), message: e.message })),
  });
  return null;
}

/** router.param handler: a malformed :sid is a 400 before any query. */
export function sidParam(req, res, next, sid) {
  if (!isSid(sid)) return res.status(400).json({ error: 'Invalid session id' });
  next();
}

// Scope of an administrator request. tenantId: null = all tenants (Super Admin only). platform: may see Super Admin
// sessions. A tenant admin without a tenant gets 403 from effectiveTenantId.
function adminScope(req) {
  const platform = req.user.role === 'SUPER_ADMIN';
  return { tenantId: effectiveTenantId(req), platform };
}

// $1 tenant scope (null = all), $2 platform (may see Super Admin sessions), $3 only this user (null = any).
// A tenant scope needs BOTH the session's and the user's tenant (a user moved to another tenant leaves the old
// tenant's history with the old tenant, and the old tenant never sees the user's new sessions).
const SCOPE_SQL = `u.deleted_at IS NULL
   AND ($1::int IS NULL OR (s.tenant_id = $1 AND u.tenant_id = $1))
   AND ($2::boolean OR u.role <> 'SUPER_ADMIN')
   AND ($3::int IS NULL OR s.user_id = $3)`;
// Live = not ended, before its maximum and within the idle limit — or kept by the D0d-3 live-emergency exception.
// The same rule as the 10-minute job (sessionService.expireSessions), so a session the job has not marked yet is
// already shown as ended and cannot be ended again (409 / not counted). idleP / capP: placeholders of the limits.
const liveSql = (idleP, capP) => `(s.ended_at IS NULL AND s.expires_at > now()
   AND (s.last_active_at > now() - make_interval(mins => ${idleP}::int)
        OR (${capP}::int > 0 AND s.tenant_id IS NOT NULL
            AND s.last_active_at > now() - make_interval(mins => ${capP}::int)
            AND ${liveEmergencySql('s.tenant_id')})))`;
const limits = () => [config.sessions.idleMinutes, config.sessions.liveEmergencyMinutes];

const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * One page of sessions. viewer: { platform, tenantId (the viewer's own tenant, for the "ended by" name) , sid }.
 */
async function listSessions({ tenantId, platform, userId, status, q, limit, offset }, viewer) {
  const params = [tenantId ?? null, platform, userId ?? null,
    q ? `%${escapeLike(q)}%` : null, status === 'recent' ? RECENT_DAYS : null, ...limits()];
  const live = liveSql('$6', '$7');
  // When an unmarked session ended: at its maximum, or when its idle limit ran out.
  const shownEnd = `CASE WHEN s.ended_at IS NOT NULL THEN s.ended_at WHEN s.expires_at <= now() THEN s.expires_at
         ELSE LEAST(s.expires_at, s.last_active_at + make_interval(mins => $6::int)) END`;
  const where = `${SCOPE_SQL}
   AND ($4::text IS NULL OR u.email ILIKE $4 OR u.full_name ILIKE $4)
   AND (CASE WHEN $5::int IS NULL THEN ${live}
             ELSE ${live} OR ${shownEnd} > now() - make_interval(days => $5::int) END)`;
  const from = `FROM user_sessions s JOIN users u ON u.id = s.user_id`;
  const { rows: [count] } = await query(`SELECT COUNT(*)::int AS total ${from} WHERE ${where}`, params);
  const { rows } = await query(
    `SELECT s.sid, s.user_id, u.email, u.full_name, u.role, s.tenant_id, t.name AS tenant_name,
            host(s.ip) AS ip, s.browser, s.os, s.device, s.created_at, s.last_active_at, s.expires_at,
            s.ended_at, s.end_kind, s.end_reason, s.ended_by,
            eb.full_name AS ended_by_name, eb.role AS ended_by_role, eb.tenant_id AS ended_by_tenant,
            ${live} AS is_live, ${shownEnd} AS shown_ended_at,
            (s.ended_at IS NULL AND s.expires_at <= now()) AS unmarked_expired
       ${from}
       LEFT JOIN tenants t ON t.id = s.tenant_id
       LEFT JOIN users eb ON eb.id = s.ended_by
      WHERE ${where}
      ORDER BY is_live DESC, s.last_active_at DESC, s.sid
      LIMIT $8 OFFSET $9`,
    [...params, limit, offset]);
  return { items: rows.map((r) => toItem(r, viewer)), total: count?.total ?? 0 };
}

const iso = (d) => (d ? new Date(d).toISOString() : null);

// Who ended a session, as the viewer may see it: a Super Admin sees every name; anyone else sees the names of their
// own tenant's users only — a Super Admin or another tenant's user is "Platform administrator" (as in the audit list).
function endedByFor(r, viewer) {
  if (r.ended_by == null) return null;
  const visible = viewer.platform
    || (r.ended_by_role !== 'SUPER_ADMIN' && r.ended_by_tenant != null && r.ended_by_tenant === viewer.tenantId);
  return visible ? { id: r.ended_by, fullName: r.ended_by_name ?? null } : { id: null, fullName: PLATFORM_ADMIN };
}

function toItem(r, viewer) {
  const live = r.is_live === true;
  // A row past its maximum or idle limit that the 10-minute job has not marked yet is shown as it will be marked.
  const unmarked = !live && r.ended_at == null;
  const endedAt = live ? null : r.shown_ended_at;
  return {
    sid: r.sid,
    sidShort: String(r.sid).slice(0, 8),
    current: viewer.sid != null && String(r.sid).toLowerCase() === String(viewer.sid).toLowerCase(),
    user: { id: r.user_id, email: r.email, fullName: r.full_name ?? null, role: r.role },
    tenant: r.tenant_id != null ? { id: r.tenant_id, name: r.tenant_name ?? null } : null,
    ip: r.ip ?? null,
    browser: r.browser ?? null,
    os: r.os ?? null,
    device: r.device ?? null,
    createdAt: iso(r.created_at),
    lastActiveAt: iso(r.last_active_at),
    expiresAt: iso(r.expires_at),
    status: live ? 'live' : 'ended',
    endKind: live ? null : unmarked ? (r.unmarked_expired ? 'expired' : 'idle') : r.end_kind,
    endReason: live ? null : unmarked ? (r.unmarked_expired ? 'max_lifetime' : 'idle_timeout') : (r.end_reason ?? null),
    endedAt: iso(endedAt),
    endedBy: live ? null : endedByFor(r, viewer),
  };
}

function pageOf(parsed) {
  return { status: parsed.status ?? 'live', q: parsed.q || null, limit: parsed.limit ?? 50, offset: parsed.offset ?? 0 };
}

/**
 * Inside a cut-off transaction (the user row already locked: users → user_sessions): end the user's LIVE sessions,
 * except `exceptSid`, and only sessions of `tenantId` when it is set. A session already past its maximum or idle
 * limit is left to the 10-minute job and not counted. Returns the ended rows { sid, user_id, tenant_id }.
 */
async function endLiveSessions(tq, { userId, exceptSid = null, tenantId = null }, how) {
  const { rows } = await tq(
    `SELECT s.sid FROM user_sessions s
      WHERE s.user_id = $1 AND ($2::uuid IS NULL OR s.sid <> $2::uuid) AND ($3::int IS NULL OR s.tenant_id = $3)
        AND ${liveSql('$4', '$5')}
      ORDER BY s.sid
      FOR UPDATE OF s`, [userId, exceptSid, tenantId, ...limits()]);
  const ended = [];
  for (const { sid } of rows) ended.push(...(await endSessions(tq, { sid }, how)));
  return ended;
}

const sameSid = (a, b) => a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase();

// ── /api/v1/security/* (SUPER_ADMIN, ADMIN) ──────────────────────────────────

// GET /api/v1/security/sessions?status=live|recent&tenant_id=&user_id=&q=&limit=&offset=
export const listAll = asyncHandler(async (req, res) => {
  const parsed = parseList(req, res);
  if (!parsed) return;
  const scope = adminScope(req);
  const page = await listSessions(
    { ...scope, userId: parsed.user_id, ...pageOf(parsed) },
    { platform: scope.platform, tenantId: req.user.tenantId ?? null, sid: req.user.sid });
  res.json(page);
});

// POST /api/v1/security/sessions/:sid/end
export const endOne = asyncHandler(async (req, res) => {
  const { sid } = req.params;
  if (sameSid(sid, req.user.sid)) return res.status(400).json(USE_SIGN_OUT);
  const scope = adminScope(req);
  const inScope = (tq) => tq(
    `SELECT s.user_id, ${liveSql('$5', '$6')} AS live
       FROM user_sessions s JOIN users u ON u.id = s.user_id WHERE s.sid = $4::uuid AND ${SCOPE_SQL}`,
    [scope.tenantId, scope.platform, null, sid, ...limits()]);
  const outcome = await withSessionLocks(async (tq) => {
    const { rows: [found] } = await inScope(tq);
    if (!found) return null;
    await lockUsers(tq, [found.user_id]);                           // users → user_sessions
    const { rows: [still] } = await inScope(tq);                     // the user may have moved meanwhile
    if (!still) return null;
    if (!still.live) return { ended: [] };                          // ended, or past its limits → 409
    const ended = await endSessions(tq, { sid }, { kind: 'ended', reason: ADMIN_END_REASON, endedBy: req.user.id });
    if (ended.length) {
      await writeSessionAudit(tq, {
        action: 'SESSION_ENDED', userId: req.user.id, tenantId: ended[0].tenant_id ?? null, sid: ended[0].sid, req,
        details: { target_user_id: found.user_id, kind: 'ended', reason: ADMIN_END_REASON, by: 'administrator' },
      });
    }
    return { ended };
  });
  if (!outcome) return res.status(404).json(NOT_FOUND);
  if (!outcome.ended.length) return res.status(409).json(ALREADY_ENDED);
  notifySessionsEnded(outcome.ended, 'ended');
  res.json({ ended: outcome.ended.length });
});

// POST /api/v1/security/users/:id/end-sessions — every live session of that user (the caller's own current session
// is kept when the caller ends their own sessions).
export const endAllOfUser = asyncHandler(async (req, res) => {
  const parsedId = UserIdParam.safeParse(req.params.id);
  if (!parsedId.success) return res.status(400).json({ error: 'Invalid user id' });
  const userId = parsedId.data;
  const scope = adminScope(req);
  const ended = await withSessionLocks(async (tq) => {
    const { rows: [user] } = await tq(
      `SELECT id FROM users
        WHERE id = $3 AND deleted_at IS NULL
          AND ($1::int IS NULL OR tenant_id = $1)
          AND ($2::boolean OR role <> 'SUPER_ADMIN')
        FOR SHARE`, [scope.tenantId, scope.platform, userId]);
    if (!user) return null;
    // A tenant admin ends only sessions of its own tenant (also for a user moved between tenants).
    const rows = await endLiveSessions(tq,
      { userId, exceptSid: userId === req.user.id ? req.user.sid : null, tenantId: scope.tenantId },
      { kind: 'ended', reason: ADMIN_END_REASON, endedBy: req.user.id });
    if (rows.length) {
      await auditEndedByUser(tq, rows, { action: 'SESSIONS_ENDED_ALL', reason: ADMIN_END_REASON, actorId: req.user.id, req });
    }
    return rows;
  });
  if (!ended) return res.status(404).json({ error: 'User not found' });
  notifySessionsEnded(ended, 'ended');
  res.json({ ended: ended.length });
});

// ── /api/v1/auth/sessions (any signed-in role: own sessions only) ────────────

// GET /api/v1/auth/sessions?status=live|recent&limit=&offset=
export const listOwn = asyncHandler(async (req, res) => {
  const parsed = parseList(req, res);
  if (!parsed) return;
  const page = await listSessions(
    { tenantId: null, platform: true, userId: req.user.id, ...pageOf(parsed), q: null },
    { platform: req.user.role === 'SUPER_ADMIN', tenantId: req.user.tenantId ?? null, sid: req.user.sid });
  res.json(page);
});

// POST /api/v1/auth/sessions/end-others — every live session of the caller except the one making the request
// ("sign out all other devices"). Those devices are told signed_out. One SESSIONS_ENDED_ALL audit row.
export const endOwnOthers = asyncHandler(async (req, res) => {
  const ended = await withSessionLocks(async (tq) => {
    await lockUsers(tq, [req.user.id]);                             // users → user_sessions
    const rows = await endLiveSessions(tq, { userId: req.user.id, exceptSid: req.user.sid },
      { kind: 'signed_out', reason: OTHERS_END_REASON, endedBy: req.user.id });
    if (rows.length) {
      await writeSessionAudit(tq, {
        action: 'SESSIONS_ENDED_ALL', userId: req.user.id, tenantId: req.user.tenantId ?? null, sid: null, req,
        details: { target_user_id: req.user.id, reason: OTHERS_END_REASON, count: rows.length, by: 'self' },
      });
    }
    return rows;
  });
  notifySessionsEnded(ended, 'signed_out');
  res.json({ ended: ended.length });
});

// POST /api/v1/auth/sessions/:sid/end — one of the caller's OTHER sessions ("sign out that device").
export const endOwn = asyncHandler(async (req, res) => {
  const { sid } = req.params;
  if (sameSid(sid, req.user.sid)) return res.status(400).json(USE_SIGN_OUT);
  const outcome = await withSessionLocks(async (tq) => {
    const { rows: [found] } = await tq(
      `SELECT s.sid FROM user_sessions s WHERE s.sid = $1::uuid AND s.user_id = $2`, [sid, req.user.id]);
    if (!found) return null;
    await lockUsers(tq, [req.user.id]);
    const { rows: [state] } = await tq(
      `SELECT ${liveSql('$2', '$3')} AS live FROM user_sessions s WHERE s.sid = $1::uuid`, [sid, ...limits()]);
    if (!state?.live) return { ended: [] };                         // ended, or past its limits → 409
    // 'signed_out': the other device is told it was signed out (not "ended by an administrator").
    const ended = await endSessions(tq, { sid, userId: req.user.id }, { kind: 'signed_out', reason: SELF_END_REASON, endedBy: req.user.id });
    if (ended.length) {
      await writeSessionAudit(tq, {
        action: 'SESSION_ENDED', userId: req.user.id, tenantId: ended[0].tenant_id ?? null, sid: ended[0].sid, req,
        details: { target_user_id: req.user.id, kind: 'signed_out', reason: SELF_END_REASON, by: 'self' },
      });
    }
    return { ended };
  });
  if (!outcome) return res.status(404).json(NOT_FOUND);
  if (!outcome.ended.length) return res.status(409).json(ALREADY_ENDED);
  notifySessionsEnded(outcome.ended, 'signed_out');
  res.json({ ended: outcome.ended.length });
});
