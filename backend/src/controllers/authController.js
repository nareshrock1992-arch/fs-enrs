import bcrypt from 'bcryptjs';
import jwt    from 'jsonwebtoken';
import { z }  from 'zod';
import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { passwordSchema } from '../validators/passwordPolicy.js';
import { JWT_VERIFY_OPTIONS, SESSION_EXPIRES_HEADER, verifyAccessToken } from '../middleware/auth.js';
import { metrics } from '../infrastructure/metrics.js';
import { logger } from '../infrastructure/logger.js';
import {
  createSession, rotateRefresh, signOutSession, writeSessionAudit, cutOffUser, withSessionLocks,
  notifySessionsEnded, revokedBody, UNAVAILABLE_BODY,
} from '../services/sessionService.js';

const log = logger.forModule('auth');

const LoginSchema = z.object({
  email:    z.string().email(),
  password: z.string().min(1),
});

export const REFRESH_COOKIE = 'refresh_token';

// 0d (§2a.7): SameSite strict, httpOnly, secure in production; cleared with exactly the same options.
export function refreshCookieOptions() {
  return { httpOnly: true, secure: config.env === 'production', sameSite: 'strict', path: '/' };
}
function setRefreshCookie(res, token, expiresAt) {
  // The cookie lives as long as the session's maximum, not a fixed 7 days.
  const maxAge = Math.max(0, new Date(expiresAt).getTime() - Date.now());
  res.cookie(REFRESH_COOKIE, token, { ...refreshCookieOptions(), maxAge });
}
const clearRefreshCookie = (res) => res.clearCookie(REFRESH_COOKIE, refreshCookieOptions());

function signAccess(user, sid) {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role, tenantId: user.tenant_id ?? null, sid },
    config.jwt.accessSecret,
    { expiresIn: config.jwt.accessExpiry, algorithm: 'HS256' }
  );
}

// The refresh token names the session and carries its current secret (only the SHA-256 is stored);
// it expires with the session.
function signRefresh(sid, secret, expiresAt) {
  const seconds = Math.max(1, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
  return jwt.sign({ typ: 'refresh', sid, rs: secret }, config.jwt.refreshSecret, { expiresIn: seconds, algorithm: 'HS256' });
}

function readRefreshCookie(req, { ignoreExpiration = false } = {}) {
  const token = req.cookies?.[REFRESH_COOKIE];
  if (!token) return { missing: true };
  try {
    const p = jwt.verify(token, config.jwt.refreshSecret, { ...JWT_VERIFY_OPTIONS, ignoreExpiration });
    if (p.typ !== 'refresh' || typeof p.sid !== 'string' || typeof p.rs !== 'string') return { legacy: true };
    return { sid: p.sid, secret: p.rs };
  } catch (err) {
    return { invalid: true, expired: err.name === 'TokenExpiredError' };
  }
}

// §2a.11: the typed e-mail only after validation, at most 120 characters. Unknown e-mails carry no tenant (Super
// Admin only); the failure reason sits in `failure_reason`, which the audit view removes for tenant admins.
async function auditFailedSignIn(req, { email, user, failureReason }) {
  metrics.increment('enrs_login_failed_total', { cause: failureReason });
  try {
    await writeSessionAudit(query, {
      action: 'SIGN_IN_FAILED', userId: user?.id ?? null, tenantId: user?.tenant_id ?? null, req,
      details: { email: String(email).slice(0, 120), failure_reason: failureReason },
    });
  } catch (err) {
    log.error('Failed sign-in not audited', { code: err.code });
  }
}

// POST /api/v1/auth/login
export const login = asyncHandler(async (req, res) => {
  const { email, password } = LoginSchema.parse(req.body);

  const { rows } = await query(
    `SELECT id, email, password_hash, full_name, role, tenant_id, is_active
     FROM users WHERE email = $1 AND deleted_at IS NULL`,
    [email.toLowerCase()]
  );

  const user = rows[0];
  if (!user) {
    await auditFailedSignIn(req, { email, user: null, failureReason: 'unknown_account' });
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  if (!user.is_active) {
    await auditFailedSignIn(req, { email, user, failureReason: 'inactive' });
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  // Password first: account-state answers below must not be observable by someone
  // who does not know the password (account enumeration).
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    await auditFailedSignIn(req, { email, user, failureReason: 'wrong_password' });
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  // Only SUPER_ADMIN is platform-wide. Any other account without a tenant is an
  // orphan (e.g. a demoted SUPER_ADMIN, or its tenant row was deleted) and must not
  // receive a token — its queries would otherwise be unscoped.
  if (user.role !== 'SUPER_ADMIN' && !user.tenant_id) {
    await auditFailedSignIn(req, { email, user, failureReason: 'account_unavailable' });
    return res.status(401).json({ error: 'Your account is not available' });
  }

  // Tenant-scoped users cannot authenticate if their tenant is deactivated or deleted.
  // SUPER_ADMIN has tenant_id = NULL and is exempt from this check.
  if (user.tenant_id) {
    const { rows: [tenant] } = await query(
      `SELECT id FROM tenants WHERE id = $1 AND is_active = true AND deleted_at IS NULL`,
      [user.tenant_id]
    );
    if (!tenant) {
      await auditFailedSignIn(req, { email, user, failureReason: 'tenant_unavailable' });
      return res.status(401).json({ error: 'Your account is not available' });
    }
  }

  // Session row + SIGN_IN audit in one transaction: no row, no token.
  const session = await withSessionLocks(async (tq) => {
    const s = await createSession(tq, { user, req });
    await tq(`UPDATE users SET last_login_at = now() WHERE id = $1`, [user.id]);
    await writeSessionAudit(tq, {
      action: 'SIGN_IN', userId: user.id, tenantId: user.tenant_id ?? null, sid: s.sid, req,
      details: { role: user.role, ...s.agent },
    });
    return s;
  });
  metrics.increment('enrs_login_success_total', {});

  // Refresh token in httpOnly cookie — secure against XSS
  setRefreshCookie(res, signRefresh(session.sid, session.secret, session.expiresAt), session.expiresAt);
  res.set(SESSION_EXPIRES_HEADER, session.expiresAt.toISOString());
  res.json({
    token: signAccess(user, session.sid),
    user:  { id: user.id, email: user.email, fullName: user.full_name, role: user.role, tenantId: user.tenant_id ?? null },
  });
});

// POST /api/v1/auth/refresh — rotates the refresh secret (compare-and-swap; 30 s grace for parallel refreshes).
// 401 bodies follow the API: { error, code: 'session_revoked', reason }. A database error is 503 (keep the token).
export const refresh = asyncHandler(async (req, res) => {
  const cookie = readRefreshCookie(req);
  if (cookie.missing) return res.status(401).json(revokedBody('no_session'));
  if (!cookie.sid) {
    // Unreadable, expired, or a pre-0d cookie without a session: sign in again.
    clearRefreshCookie(res);
    return res.status(401).json(revokedBody(cookie.expired ? 'expired' : 'no_session'));
  }

  let result;
  try {
    result = await rotateRefresh(cookie.sid, cookie.secret, { req });
  } catch (err) {
    log.error('Refresh failed — session store unavailable (503)', { code: err.code, message: err.message });
    return res.status(503).json(UNAVAILABLE_BODY);
  }
  if (!result.ok) {
    clearRefreshCookie(res);
    return res.status(401).json(revokedBody(result.reason));
  }

  setRefreshCookie(res, signRefresh(result.sid, result.secret, result.expiresAt), result.expiresAt);
  res.set(SESSION_EXPIRES_HEADER, result.expiresAt.toISOString());
  res.json({ token: signAccess(result.user, result.sid) });
});

// POST /api/v1/auth/logout — ends ONLY this device's session. Works with the refresh cookie alone (an expired
// access token is fine); without a cookie a valid access token names the session. Clears the cookie only once the
// session has ended (or there is nothing to end); a database error returns 503 and keeps it so the browser can retry.
export const logout = asyncHandler(async (req, res) => {
  const cookie = readRefreshCookie(req, { ignoreExpiration: true });
  let sid = null;
  let secret = null;
  if (cookie.sid) {
    ({ sid, secret } = cookie);
  } else {
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ')) {
      try { sid = verifyAccessToken(header.slice(7)).sid ?? null; } catch { /* no valid token: nothing to end */ }
    }
  }
  if (sid) {
    try {
      await signOutSession({ sid, secret, req });
    } catch (err) {
      // The session could not be ended: keep the cookie, so the browser can retry the sign-out.
      log.error('Sign-out could not end the session (503)', { code: err.code, message: err.message });
      return res.status(503).json(UNAVAILABLE_BODY);
    }
  }
  clearRefreshCookie(res);   // only after the session has ended (or there was none to end)
  res.json({ ok: true });
});

// GET /api/v1/auth/me
export const me = asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT id, email, full_name, role, tenant_id, last_login_at, created_at
     FROM users WHERE id = $1 AND deleted_at IS NULL`,
    [req.user.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  res.json(rows[0]);
});

// POST /api/v1/auth/change-password — ends every OTHER session of the account at once (this one keeps working).
export const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = z.object({
    currentPassword: z.string().min(1),
    newPassword:     passwordSchema,
  }).parse(req.body);

  const { rows } = await query(
    `SELECT password_hash FROM users WHERE id = $1`, [req.user.id]
  );
  const valid = await bcrypt.compare(currentPassword, rows[0].password_hash);
  if (!valid) return res.status(400).json({ error: 'Current password is incorrect' });

  const hash = await bcrypt.hash(newPassword, 12);
  const ended = await withSessionLocks(async (tq) => {
    await tq(`UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2`, [hash, req.user.id]);
    return cutOffUser(tq, {
      userId: req.user.id, reason: 'password_changed', actorId: req.user.id, exceptSid: req.user.sid, req,
    });
  });
  notifySessionsEnded(ended, 'revoked');
  res.json({ ok: true });
});
