import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import { hasTenantContext, TENANT_CONTEXT_REQUIRED } from './tenantScope.js';
import { checkAccess, revokedBody, UNAVAILABLE_BODY } from '../services/sessionService.js';
import { logger } from '../infrastructure/logger.js';

const log = logger.forModule('auth');

// 0d: HS256 only, on every verify (API, socket, refresh, media links). Rejects alg "none" and any other algorithm.
export const JWT_VERIFY_OPTIONS = Object.freeze({ algorithms: ['HS256'] });
export const verifyAccessToken = (token) => jwt.verify(token, config.jwt.accessSecret, JWT_VERIFY_OPTIONS);

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// Real user activity moves the idle clock: the browser's X-User-Active header (a key / click / focus in the last
// 60 s) or any write. Polling pages send neither, so they no longer keep a session alive.
export const isUserActivity = (req) => String(req.headers?.['x-user-active'] ?? '') === '1' || WRITES.has(req.method);

export const SESSION_EXPIRES_HEADER = 'X-Session-Expires-At';

function bearerOf(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
}

/**
 * Verify the token, then the session (one query). On success sets req.user = { id, email, role, tenantId, sid }
 * and the X-Session-Expires-At header. Otherwise answers the request itself:
 *   bad / expired token → 401 (unchanged messages, the browser refreshes)
 *   session not usable  → 401 { code: 'session_revoked', reason }
 *   database error      → 503 { code: 'auth_unavailable' }   (fail closed; nobody is signed out)
 * Resolves true when the request may continue.
 */
export async function authenticateRequest(req, res, token, { requireTenant, active = isUserActivity(req) }) {
  let claims;
  try {
    claims = verifyAccessToken(token);
  } catch (err) {
    res.status(401).json({ error: err.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token' });
    return false;
  }
  let result;
  try {
    result = await checkAccess(claims, { active });
  } catch (err) {
    log.error('Session check failed — request refused (503)', { code: err.code, message: err.message });
    res.status(503).json(UNAVAILABLE_BODY);
    return false;
  }
  if (!result.ok) {
    res.status(401).json(revokedBody(result.reason));
    return false;
  }
  req.user = result.user;
  if (result.expiresAt) res.set(SESSION_EXPIRES_HEADER, new Date(result.expiresAt).toISOString());
  // Fail closed: a non-SUPER_ADMIN identity without a valid tenant must never
  // reach tenant-scoped handlers (their SQL would otherwise read "no tenant" as
  // "all tenants").
  if (requireTenant && !hasTenantContext(req.user)) {
    res.status(403).json(TENANT_CONTEXT_REQUIRED);
    return false;
  }
  return true;
}

const guard = (tokenOf, requireTenant) => (req, res, next) => {
  const token = tokenOf(req);
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  authenticateRequest(req, res, token, { requireTenant })
    .then((ok) => { if (ok) next(); })
    .catch(next);
};

// Attach req.user = { id, email, role, tenantId, sid } from Bearer token + live session
export const requireAuth = guard(bearerOf, true);

// Self-service routes that touch only the caller's own session: session-checked, but an account without a
// tenant still passes (least privilege for everything else).
export const requireAuthSelf = guard(bearerOf, false);

// Media streaming auth — accepts Bearer header OR ?token= query param.
// Used for audio stream/download endpoints so <audio src> and <a download>
// work without client-side fetch (browsers can't set Authorization headers).
// ?token= is DEPRECATED (docs/media-rbac.md); the UI uses scoped ?sig= links. Session-checked like Bearer.
export const requireAuthOrToken = guard((req) => bearerOf(req) || (typeof req.query?.token === 'string' ? req.query.token : null), true);

// Optional auth — populates req.user only for a token with a live session; never fails open:
// a bad, expired or revoked token means "no user"; a database error is 503 (not "anonymous with a token").
export function optionalAuth(req, res, next) {
  const token = bearerOf(req);
  if (!token) return next();
  let claims;
  try { claims = verifyAccessToken(token); } catch { return next(); }
  checkAccess(claims, { active: isUserActivity(req) })
    .then((result) => {
      if (result.ok) {
        req.user = result.user;
        if (result.expiresAt) res.set(SESSION_EXPIRES_HEADER, new Date(result.expiresAt).toISOString());
      }
      next();
    })
    .catch((err) => {
      log.error('Session check failed — request refused (503)', { code: err.code, message: err.message });
      res.status(503).json(UNAVAILABLE_BODY);
    });
}
