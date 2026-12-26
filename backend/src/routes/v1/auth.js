import { Router } from 'express';
import rateLimit  from 'express-rate-limit';
import jwt        from 'jsonwebtoken';
import { requireAuth } from '../../middleware/auth.js';
import * as ctrl from '../../controllers/authController.js';
import * as sessions from '../../controllers/sessionController.js';
import { sessionEndLimiter } from './security.js';
import { isSid } from '../../services/sessionService.js';
import { config } from '../../config/index.js';
import { JWT_VERIFY_OPTIONS } from '../../middleware/auth.js';

const router = Router();

export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 minutes
  max: 10,
  message: { error: 'Too many login attempts, please try again later' },
  standardHeaders: true,
  legacyHeaders: false,
});

// 0d: refresh has its own limit (before: only the global 300/min). Counted PER SESSION, not per address: behind
// nginx a whole floor shares one address, and after a restart every tab refreshes at once. The bucket is the sid in
// the refresh cookie, taken only from a cookie signed with the server's refresh key (expiry ignored: an expired
// cookie still names its session). A forged or unreadable cookie → per address, so nobody can push requests into
// another session's bucket. A session refreshes about every 15 min per tab (plus socket re-authentication), so 30 per
// 5 min is generous for one person and still stops a replay loop.
export function refreshLimitKey(req) {
  try {
    const sid = jwt.verify(String(req.cookies?.refresh_token ?? ''), config.jwt.refreshSecret,
      { ...JWT_VERIFY_OPTIONS, ignoreExpiration: true })?.sid;
    if (isSid(sid)) return `sid:${sid.toLowerCase()}`;
  } catch { /* forged, unreadable or missing cookie: fall back to the address */ }
  return `ip:${req.ip}`;
}
export const refreshLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 30,
  keyGenerator: refreshLimitKey,
  message: { error: 'Too many session refreshes, please try again shortly', code: 'rate_limited' },
  standardHeaders: true,
  legacyHeaders: false,
});

router.post('/login',           loginLimiter, ctrl.login);
router.post('/refresh',         refreshLimiter, ctrl.refresh);
// Logout ends the session named by the refresh cookie (or by a valid access token when there is no cookie), so it
// works with an expired access token and for an account without a tenant. No other route is reachable that way.
router.post('/logout',          ctrl.logout);
router.get( '/me',              requireAuth, ctrl.me);
router.post('/change-password', requireAuth, ctrl.changePassword);
// 0d PR 2: the caller's own sessions (any role); ending one of the caller's OTHER sessions (own current: Sign out).
router.param('sid', sessions.sidParam);
router.get( '/sessions',          requireAuth, sessions.listOwn);
router.post('/sessions/end-others', requireAuth, sessionEndLimiter, sessions.endOwnOthers);
router.post('/sessions/:sid/end', requireAuth, sessionEndLimiter, sessions.endOwn);

export default router;
