// ── 0d: tracked sign-in sessions and revocation ──────────────────────────────
//
// Plan: FS-ENGINEERING/feature-briefs/enrs-0d-sessions-revocation.md (owner-approved 2026-12-26).
//
// One user_sessions row per sign-in (migration 061). The access token and the refresh token carry its `sid`;
// every authenticated request, socket and signed media link is checked against the row with ONE query
// (session + user + tenant). The refresh token also carries a random secret; only its SHA-256 is stored.
//
//   ended / unknown / expired / idle session, user inactive or deleted, tenant inactive or deleted, or the role /
//   tenant in the token ≠ the user's current role / tenant  →  401 { code: 'session_revoked', reason }
//   database error                                           →  503 { code: 'auth_unavailable' } — fail closed,
//                                                               and no session is ended because of it.
//
// Reasons for the browser: ended | signed_out | expired | idle | revoked | no_session.
// Lock order for every cut-off: tenants → users → user_sessions, in one transaction, one retry on deadlock.
// Never logged or audited: tokens, refresh secrets, their hashes, passwords.

import crypto from 'crypto';
import net from 'net';
import { query, withTransaction } from '../db/pool.js';
import { config } from '../config/index.js';
import { logger } from '../infrastructure/logger.js';

const log = logger.forModule('sessions');

export const REFRESH_GRACE_SEC  = 30;      // §2a.1: the previous refresh secret stays valid this long
export const TOUCH_INTERVAL_SEC = 60;      // §2a.11: last_active_at moves at most once a minute
export const HISTORY_DAYS       = 90;      // D0d-2: ended sessions kept for the history
export const EXPIRE_JOB_MS      = 10 * 60 * 1000;
export const PURGE_JOB_MS       = 24 * 60 * 60 * 1000;

export const REVOKE_REASONS = ['ended', 'signed_out', 'expired', 'idle', 'revoked', 'no_session'];
// end_kind (stored) → reason the browser is told.
const CLIENT_REASON = { signed_out: 'signed_out', ended: 'ended', expired: 'expired', idle: 'idle', revoked: 'revoked', reuse: 'revoked' };
export const clientReason = (endKind) => CLIENT_REASON[endKind] || 'ended';

export const revokedBody = (reason) => ({
  error: 'Your session has ended. Please sign in again.', code: 'session_revoked', reason,
});
export const UNAVAILABLE_BODY = Object.freeze({
  error: 'Sign-in cannot be checked right now. Please try again in a moment.', code: 'auth_unavailable',
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isSid = (v) => typeof v === 'string' && UUID_RE.test(v);

export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const newRefreshSecret = () => crypto.randomBytes(32).toString('base64url');
// The secret that follows `secret` in this session. Deterministic, so the parallel refreshes of the 30 s grace all
// receive the same new pair without the new secret ever being stored (only its hash is). Deriving it needs ALL of:
// the server key (a subkey of JWT_REFRESH_SECRET used for nothing else), the session's random salt (only in the
// database, user_sessions.rotation_salt) and the presented secret (only in the cookie).
export const newRotationSalt = () => crypto.randomBytes(16).toString('base64url');
const rotationKey = () => crypto.createHmac('sha256', String(config.jwt.refreshSecret))
  .update('fs-enrs:refresh-rotate-key:v1').digest();
export function nextRefreshSecret(sid, salt, secret) {
  if (!salt) throw new Error('nextRefreshSecret: session salt missing');
  return crypto.createHmac('sha256', rotationKey()).update(`v1:${sid}:${salt}:${secret}`).digest('base64url');
}

// ── request facts (approximate device; never a decision input) ───────────────
export function describeAgent(userAgent) {
  const s = String(userAgent || '');
  if (!s) return { browser: null, os: null, device: null };
  const browser = /Edg(e|A|iOS)?\//.test(s) ? 'Edge' : /OPR\/|Opera/.test(s) ? 'Opera' : /Firefox\/|FxiOS/.test(s) ? 'Firefox'
    : /Chrome\/|CriOS/.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'Other';
  const os = /Windows/.test(s) ? 'Windows' : /iPhone|iPad|iPod/.test(s) ? 'iOS' : /Android/.test(s) ? 'Android'
    : /CrOS/.test(s) ? 'ChromeOS' : /Mac OS X|Macintosh/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : 'Other';
  const device = /iPad|Tablet/.test(s) || (/Android/.test(s) && !/Mobile/.test(s)) ? 'tablet'
    : /Mobi|iPhone|iPod/.test(s) ? 'mobile' : 'desktop';
  return { browser, os, device };
}
const userAgentOf = (req) => (String(req?.headers?.['user-agent'] || '').slice(0, 512) || null);
export function clientIp(req) {
  const ip = String(req?.ip || req?.socket?.remoteAddress || '').trim();
  return net.isIP(ip) ? ip : null;
}

// ── audit (0e audit_logs with tenant_id) ──────────────────────────────────────
// user_id: the account the record is about (sign-in, sign-out, expiry) or the administrator who acted (cut-offs,
// with details.target_user_id). tenant_id: that account's tenant (NULL = platform, Super Admin only).
export async function writeSessionAudit(q, { action, userId = null, tenantId = null, sid = null, details = {}, req = null }) {
  await q(
    `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details, tenant_id, ip_address, http_method, http_path, user_agent)
     VALUES ($1, $2, 'user_session', $3, $4, $5, $6, $7, $8, $9)`,
    [userId, action, sid, JSON.stringify(details), tenantId ?? null, clientIp(req),
      req?.method ? String(req.method).slice(0, 8) : null,
      req ? String(req.originalUrl || req.url || '').split('?')[0].slice(0, 512) || null : null,
      userAgentOf(req)],
  );
}

// ── sign-in ───────────────────────────────────────────────────────────────────
/** Inside the sign-in transaction: new session row. Returns the plain secret (for the cookie only). */
export async function createSession(tq, { user, req }) {
  const secret = newRefreshSecret();
  const ua = userAgentOf(req);
  const agent = describeAgent(ua);
  const { rows: [s] } = await tq(
    `INSERT INTO user_sessions (user_id, tenant_id, expires_at, ip, user_agent, browser, os, device, refresh_hash, rotation_salt)
     VALUES ($1, $2, now() + make_interval(hours => $3::int), $4, $5, $6, $7, $8, $9, $10)
     RETURNING sid, expires_at`,
    [user.id, user.tenant_id ?? null, config.sessions.maxHours, clientIp(req), ua,
      agent.browser, agent.os, agent.device, sha256(secret), newRotationSalt()],
  );
  return { sid: s.sid, secret, expiresAt: new Date(s.expires_at), agent };
}

// ── the one lookup: session + user + tenant ───────────────────────────────────
const SESSION_SQL = `
  SELECT s.sid, s.user_id, s.tenant_id AS session_tenant_id, s.expires_at, s.ended_at, s.end_kind,
         s.live_exception_at, s.rotation_salt,
         u.email, u.role, u.tenant_id AS user_tenant_id, u.is_active AS user_active,
         (u.deleted_at IS NOT NULL) AS user_deleted,
         t.id AS tenant_found, t.is_active AS tenant_active, (t.deleted_at IS NOT NULL) AS tenant_deleted,
         (s.expires_at <= now())                                          AS is_expired,
         (s.last_active_at <= now() - make_interval(mins => $2::int))     AS is_idle,
         (s.last_active_at <= now() - make_interval(secs => ${TOUCH_INTERVAL_SEC})) AS touch_due,
         (s.last_active_at >  now() - make_interval(mins => $3::int))     AS within_live_cap
    FROM user_sessions s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN tenants t ON t.id = u.tenant_id
   WHERE s.sid = $1`;

async function loadSession(sid) {
  const { rows: [row] } = await query(SESSION_SQL, [sid, config.sessions.idleMinutes, config.sessions.liveEmergencyMinutes]);
  return row ?? null;
}

const fail = (reason) => ({ ok: false, reason });
const endAs = (kind, endReason) => ({ ok: false, reason: clientReason(kind), end: { kind, endReason } });

/** Pure decision on a loaded row. `claims` = verified access-token claims (null for refresh). */
export function evaluateSession(row, claims) {
  if (!row) return fail('no_session');
  if (row.ended_at) return fail(clientReason(row.end_kind));
  if (claims && Number(claims.id) !== row.user_id) return fail('no_session');
  if (row.user_deleted || !row.user_active) return endAs('revoked', 'user_unavailable');
  const userTenant = row.user_tenant_id ?? null;
  if ((row.session_tenant_id ?? null) !== userTenant) return endAs('revoked', 'tenant_changed');
  if (userTenant === null && row.role !== 'SUPER_ADMIN') return endAs('revoked', 'tenant_unavailable');
  if (userTenant !== null && (!row.tenant_found || !row.tenant_active || row.tenant_deleted)) return endAs('revoked', 'tenant_unavailable');
  if (claims && (claims.role !== row.role || (claims.tenantId ?? null) !== userTenant)) return endAs('revoked', 'role_changed');
  if (row.is_expired) return endAs('expired', 'max_lifetime');
  if (row.is_idle) return { ok: false, idle: true, reason: 'idle', end: { kind: 'idle', endReason: 'idle_timeout' } };
  return { ok: true };
}

// ── D0d-3: live emergency (decided here, never by the browser) ────────────────
// A live ERS conference = an ACTIVE incident; a live ENS campaign = queued / running / paused (the states the
// campaign engine and the dashboard treat as live). `t` is an SQL expression for the tenant id.
export const liveEmergencySql = (t) => `(
  EXISTS (SELECT 1 FROM ers_incidents i JOIN ers_configurations e ON e.id = i.ers_configuration_id
           WHERE i.status = 'ACTIVE' AND i.deleted_at IS NULL AND COALESCE(i.tenant_id, e.tenant_id) = ${t})
  OR EXISTS (SELECT 1 FROM ens_campaigns c JOIN ens_configurations n ON n.id = c.ens_configuration_id
           WHERE c.status IN ('queued', 'running', 'paused') AND n.tenant_id = ${t}))`;

export async function tenantHasLiveEmergency(tenantId) {
  if (tenantId == null) return false;
  const { rows: [r] } = await query(`SELECT ${liveEmergencySql('$1::int')} AS live`, [tenantId]);
  return r?.live === true;
}

// An idle session is kept only while its tenant has a live emergency, at most liveEmergencyMinutes after the last
// real activity, never past the maximum (expired is decided before). Super Admins have no tenant: no exception.
async function keepForLiveEmergency(row) {
  const cap = config.sessions.liveEmergencyMinutes;
  if (!cap || row.user_tenant_id == null || !row.within_live_cap) return false;
  if (!(await tenantHasLiveEmergency(row.user_tenant_id))) return false;
  if (!row.live_exception_at) {
    await withTransaction(async (tq) => {
      const { rows } = await tq(
        `UPDATE user_sessions SET live_exception_at = now() WHERE sid = $1 AND live_exception_at IS NULL RETURNING sid`,
        [row.sid]);
      if (rows.length) {
        await writeSessionAudit(tq, {
          action: 'SESSION_KEPT_LIVE_EMERGENCY', userId: row.user_id, tenantId: row.user_tenant_id, sid: row.sid,
          details: { idle_minutes: config.sessions.idleMinutes, cap_minutes: cap },
        });
      }
    });
  }
  return true;
}

// ── ending sessions ───────────────────────────────────────────────────────────
const listeners = new Set();
/** socketService registers here: (endedRows, clientReason) after the commit. */
export function onSessionsEnded(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function notifySessionsEnded(rows, reason) {
  if (!rows?.length) return;
  for (const fn of listeners) {
    try { fn(rows, reason); } catch (err) { log.error('Session end listener failed', { message: err.message }); }
  }
}

/**
 * Inside a transaction: end the live sessions that match `filter`, return { sid, user_id, tenant_id }.
 * filter: { sid } | { userId, exceptSid? } | { tenantId } (sessions of the tenant or of its users).
 */
export async function endSessions(tq, filter, { kind, reason, endedBy = null }) {
  const p = [kind, reason, endedBy];
  const conds = ['ended_at IS NULL'];
  const add = (v, sql) => { p.push(v); conds.push(sql.replace('?', `$${p.length}`)); };
  if (filter.sid) add(filter.sid, 'sid = ?::uuid');
  if (filter.userId != null) add(filter.userId, 'user_id = ?::int');
  if (filter.tenantId != null) {
    p.push(filter.tenantId);
    const n = p.length;
    conds.push(`(tenant_id = $${n}::int OR user_id IN (SELECT id FROM users WHERE tenant_id = $${n}::int))`);
  }
  if (filter.exceptSid) add(filter.exceptSid, 'sid <> ?::uuid');
  if (conds.length === 1) throw new Error('endSessions: a filter is required');
  const { rows } = await tq(
    `UPDATE user_sessions SET ended_at = now(), end_kind = $1, end_reason = $2, ended_by = $3
      WHERE ${conds.join(' AND ')}
      RETURNING sid, user_id, tenant_id`, p);
  return rows;
}

/** One audit row per affected user (cut-offs). */
export async function auditEndedByUser(tq, rows, { action = 'SESSIONS_ENDED_ALL', reason, actorId = null, req = null }) {
  const byUser = new Map();
  for (const r of rows) {
    const e = byUser.get(r.user_id) ?? { tenantId: r.tenant_id ?? null, count: 0 };
    e.count += 1;
    byUser.set(r.user_id, e);
  }
  for (const [userId, e] of byUser) {
    await writeSessionAudit(tq, {
      action, userId: actorId ?? userId, tenantId: e.tenantId, sid: null, req,
      details: { target_user_id: userId, reason, count: e.count, by: actorId ? 'administrator' : 'system' },
    });
  }
}

/** A transaction with one retry when PostgreSQL picked it as a deadlock victim (§2a.10). */
export async function withSessionLocks(fn) {
  try {
    return await withTransaction(fn);
  } catch (err) {
    if (err?.code !== '40P01') throw err;
    log.warn('Deadlock while ending sessions — retrying once');
    return withTransaction(fn);
  }
}

/** Lock order tenants → users → user_sessions: lock the user rows (FOR SHARE) before their sessions. */
export async function lockUsers(tq, userIds) {
  if (!userIds.length) return;
  await tq(`SELECT id FROM users WHERE id = ANY($1::int[]) ORDER BY id FOR SHARE`, [userIds]);
}

/** Inside a cut-off transaction: end every live session of a user (except `exceptSid`) and audit it. */
export async function cutOffUser(tq, { userId, reason, actorId = null, exceptSid = null, req = null }) {
  const rows = await endSessions(tq, { userId, exceptSid }, { kind: 'revoked', reason, endedBy: actorId });
  if (rows.length) await auditEndedByUser(tq, rows, { reason, actorId, req });
  return rows;
}

/** Inside a cut-off transaction (tenant row already locked): end the sessions of a tenant and its users. */
export async function cutOffTenant(tq, { tenantId, reason, actorId = null, req = null }) {
  await tq(`SELECT id FROM users WHERE tenant_id = $1 ORDER BY id FOR SHARE`, [tenantId]);
  const rows = await endSessions(tq, { tenantId }, { kind: 'revoked', reason, endedBy: actorId });
  if (rows.length) await auditEndedByUser(tq, rows, { reason, actorId, req });
  return rows;
}

// A session the check found unusable (state changed, expired, idle) is ended now, so the list, the audit and the
// sockets agree. Idempotent: only the first ender writes the audit row.
async function endFound(row, { kind, endReason }) {
  const ended = await withTransaction(async (tq) => {
    const rows = await endSessions(tq, { sid: row.sid }, { kind, reason: endReason });
    if (rows.length) {
      await writeSessionAudit(tq, {
        action: kind === 'expired' || kind === 'idle' ? 'SESSION_EXPIRED' : 'SESSION_ENDED',
        userId: row.user_id, tenantId: rows[0].tenant_id ?? null, sid: row.sid,
        details: { kind, reason: endReason, by: 'system' },
      });
    }
    return rows;
  });
  notifySessionsEnded(ended, clientReason(kind));
}

// ── the per-request check ─────────────────────────────────────────────────────
/**
 * claims: verified access-token (or media-link) claims { id, role, tenantId, sid, email? }.
 * active: the request is real user activity (X-User-Active: 1, or a write) → may move last_active_at.
 * Resolves { ok: true, user, expiresAt } or { ok: false, reason }. Rejects only on a database error.
 */
export async function checkAccess(claims, { active = false } = {}) {
  if (!isSid(claims?.sid)) return fail('no_session');
  const row = await loadSession(claims.sid);
  const v = evaluateSession(row, claims);
  if (!v.ok) {
    if (!(v.idle && (await keepForLiveEmergency(row)))) {
      if (v.end) await endFound(row, v.end);
      return fail(v.reason);
    }
  }
  if (active && row.touch_due) {
    try {
      await query(
        `UPDATE user_sessions SET last_active_at = now()
          WHERE sid = $1 AND ended_at IS NULL AND last_active_at <= now() - make_interval(secs => ${TOUCH_INTERVAL_SEC})`,
        [row.sid]);
    } catch (err) {
      // The check itself succeeded; a lost activity mark only shortens the idle window a little.
      log.warn('Session activity not recorded', { code: err.code });
    }
  }
  return {
    ok: true,
    expiresAt: new Date(row.expires_at),
    user: { id: row.user_id, email: claims.email ?? row.email, role: row.role, tenantId: row.user_tenant_id ?? null, sid: row.sid },
  };
}

// ── refresh: compare-and-swap rotation with a 30 s grace ──────────────────────
/**
 * Resolves { ok: true, user, secret, expiresAt } (secret = the new refresh secret) or { ok: false, reason }.
 * A re-used old secret after the grace window ends that session (REFRESH_REUSE_DETECTED).
 */
export async function rotateRefresh(sid, secret, { req = null } = {}) {
  if (!isSid(sid) || typeof secret !== 'string' || !secret) return fail('no_session');
  const row = await loadSession(sid);
  const v = evaluateSession(row, null);
  if (!v.ok && !(v.idle && (await keepForLiveEmergency(row)))) {
    if (v.end) await endFound(row, v.end);
    return fail(v.reason);
  }
  const presented = sha256(secret);
  const next = nextRefreshSecret(sid, row.rotation_salt, secret);
  const nextHash = sha256(next);
  const user = { id: row.user_id, email: row.email, role: row.role, tenant_id: row.user_tenant_id ?? null };

  const { rows: [won] } = await query(
    `UPDATE user_sessions SET prev_refresh_hash = refresh_hash, refresh_hash = $3, rotated_at = now()
      WHERE sid = $1 AND refresh_hash = $2 AND ended_at IS NULL AND expires_at > now()
      RETURNING expires_at`,
    [sid, presented, nextHash]);
  if (won) return { ok: true, user, sid, secret: next, expiresAt: new Date(won.expires_at) };

  // Lost the swap: a parallel refresh with the same secret (grace → the same new pair) or a re-used old secret.
  const { rows: [cur] } = await query(
    `SELECT refresh_hash, prev_refresh_hash, ended_at, end_kind, expires_at,
            (rotated_at IS NOT NULL AND rotated_at > now() - make_interval(secs => ${REFRESH_GRACE_SEC})) AS in_grace
       FROM user_sessions WHERE sid = $1`, [sid]);
  if (!cur) return fail('no_session');
  if (cur.ended_at) return fail(clientReason(cur.end_kind));
  if (cur.in_grace && cur.prev_refresh_hash === presented && cur.refresh_hash === nextHash) {
    return { ok: true, user, sid, secret: next, expiresAt: new Date(cur.expires_at), grace: true };
  }

  const ended = await withTransaction(async (tq) => {
    const rows = await endSessions(tq, { sid }, { kind: 'reuse', reason: 'refresh_reuse' });
    if (rows.length) {
      await writeSessionAudit(tq, {
        action: 'REFRESH_REUSE_DETECTED', userId: row.user_id, tenantId: rows[0].tenant_id ?? null, sid, req,
        details: { reason: 'refresh_reuse', by: 'system' },
      });
    }
    return rows;
  });
  if (ended.length) log.warn('Refresh token re-use detected — session ended', { userId: row.user_id });
  notifySessionsEnded(ended, 'revoked');
  return fail('revoked');
}

// ── sign-out ──────────────────────────────────────────────────────────────────
/**
 * End one session on sign-out. With `secret` (refresh cookie) the secret must match the current or previous one;
 * without it the caller proved the sid with a valid access token. Returns true when a live session was ended.
 */
export async function signOutSession({ sid, secret = null, req = null }) {
  if (!isSid(sid)) return false;
  const ended = await withTransaction(async (tq) => {
    const { rows } = await tq(
      `UPDATE user_sessions SET ended_at = now(), end_kind = 'signed_out', end_reason = 'sign_out', ended_by = user_id
        WHERE sid = $1 AND ended_at IS NULL
          AND ($2::text IS NULL OR refresh_hash = $2 OR prev_refresh_hash = $2)
        RETURNING sid, user_id, tenant_id`,
      [sid, secret ? sha256(secret) : null]);
    if (rows.length) {
      await writeSessionAudit(tq, {
        action: 'SIGN_OUT', userId: rows[0].user_id, tenantId: rows[0].tenant_id ?? null, sid, req, details: {},
      });
    }
    return rows;
  });
  notifySessionsEnded(ended, 'signed_out');
  return ended.length > 0;
}

// ── jobs ──────────────────────────────────────────────────────────────────────
/**
 * Mark live sessions past their maximum or idle limit as ended (D0d-3 respected). Idempotent.
 * Lock order: this single statement row-locks only user_sessions; the audit INSERT then takes FOR KEY SHARE on the
 * users / tenants rows it references — the reverse of a cut-off (tenants → users → user_sessions). That cannot
 * deadlock because cut-offs lock tenants and users with FOR NO KEY UPDATE / FOR SHARE, which never conflict with FOR
 * KEY SHARE. Only an UPDATE that changes a key column (a user's e-mail, a tenant's code) takes the conflicting lock;
 * PostgreSQL then aborts one side: the cut-off retries once (withSessionLocks), the job runs again in 10 minutes.
 */
export async function expireSessions() {
  const { idleMinutes, liveEmergencyMinutes } = config.sessions;
  const { rows } = await query(
    `WITH ended AS (
       UPDATE user_sessions s
          SET ended_at   = now(),
              end_kind   = CASE WHEN s.expires_at <= now() THEN 'expired' ELSE 'idle' END,
              end_reason = CASE WHEN s.expires_at <= now() THEN 'max_lifetime' ELSE 'idle_timeout' END
        WHERE s.ended_at IS NULL
          AND (s.expires_at <= now()
               OR (s.last_active_at <= now() - make_interval(mins => $1::int)
                   AND NOT ($2::int > 0 AND s.tenant_id IS NOT NULL
                            AND s.last_active_at > now() - make_interval(mins => $2::int)
                            AND ${liveEmergencySql('s.tenant_id')})))
        RETURNING s.sid, s.user_id, s.tenant_id, s.end_kind, s.end_reason
     ), audited AS (
       INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details, tenant_id)
       SELECT user_id, 'SESSION_EXPIRED', 'user_session', sid::text,
              jsonb_build_object('kind', end_kind, 'reason', end_reason, 'by', 'system'), tenant_id
         FROM ended
     )
     SELECT sid, user_id, tenant_id, end_kind FROM ended`,
    [idleMinutes, liveEmergencyMinutes]);
  for (const kind of ['expired', 'idle']) {
    notifySessionsEnded(rows.filter(r => r.end_kind === kind), clientReason(kind));
  }
  return rows.length;
}

/** Delete session history older than HISTORY_DAYS. Idempotent. */
export async function purgeEndedSessions() {
  const { rowCount } = await query(
    `DELETE FROM user_sessions WHERE ended_at IS NOT NULL AND ended_at < now() - make_interval(days => $1::int)`,
    [HISTORY_DAYS]);
  return rowCount ?? 0;
}

let jobTimers = [];
/** Started by server.js beside startBackgroundJobs(); never at import time. */
export function startSessionJobs() {
  if (jobTimers.length) return;
  const run = (name, fn) => () => fn()
    .then((n) => { if (n) log.info(`Session job ${name}`, { count: n }); })
    .catch((err) => log.warn(`Session job ${name} failed`, { code: err.code, message: err.message }));
  const first = setTimeout(run('expire', expireSessions), 15_000);
  const expire = setInterval(run('expire', expireSessions), EXPIRE_JOB_MS);
  const purge = setInterval(run('purge', purgeEndedSessions), PURGE_JOB_MS);
  jobTimers = [first, expire, purge];
  for (const t of jobTimers) t.unref?.();
}
export function stopSessionJobs() {
  for (const t of jobTimers) { clearTimeout(t); clearInterval(t); }
  jobTimers = [];
}
