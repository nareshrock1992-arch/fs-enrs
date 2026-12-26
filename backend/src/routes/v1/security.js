import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../../middleware/auth.js';
import { superAdminOrAdmin } from '../../middleware/rbac.js';
import * as ctrl from '../../controllers/sessionController.js';

// 0d PR 2 — Security → Active sessions. SUPER_ADMIN: all tenants (optional ?tenant_id=); ADMIN: own tenant's users
// only (never Super Admin sessions; anything else is 404); other roles 403. See controllers/sessionController.js.
const router = Router();
router.use(requireAuth, superAdminOrAdmin);
router.param('sid', ctrl.sidParam);

// Ending sessions: besides the global 300/min, at most 60 per 5 min per signed-in administrator (a scripted loop
// over every session id cannot run unchecked). Counted per user, so a shared office address is not one bucket.
export const sessionEndLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => `user:${req.user?.id ?? req.ip}`,
  message: { error: 'Too many session actions, please try again shortly', code: 'rate_limited' },
  standardHeaders: true,
  legacyHeaders: false,
});

router.get( '/sessions',                 ctrl.listAll);
router.post('/sessions/:sid/end',        sessionEndLimiter, ctrl.endOne);
router.post('/users/:id/end-sessions',   sessionEndLimiter, ctrl.endAllOfUser);

export default router;
