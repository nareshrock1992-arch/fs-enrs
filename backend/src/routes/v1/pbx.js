import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../../middleware/auth.js';
import { superAdminOrAdmin } from '../../middleware/rbac.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import * as ctrl from '../../controllers/pbxNumbersController.js';
import { getStatus } from '../../controllers/pbxStatusController.js';

// PBX REL-1 — Telephony & routing → Numbers (read-only). SUPER_ADMIN: all tenants (optional ?tenant_id=) plus numbers
// found on the server; ADMIN: own tenant only; other roles 403. See controllers/pbxNumbersController.js.
const router = Router();
router.use(requireAuth, superAdminOrAdmin);

// Each test asks FreeSWITCH a dozen read commands: at most 30 a minute per signed-in administrator.
export const explainLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: (req) => `user:${req.user?.id ?? req.ip}`,
  message: { error: 'Too many tests in a short time. Wait a moment and try again.', code: 'rate_limited' },
  standardHeaders: true,
  legacyHeaders: false,
});

// The status page refreshes every 30 s; each check asks FreeSWITCH up to 3 read commands and runs up to 4 queries.
export const statusLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  keyGenerator: (req) => `user:${req.user?.id ?? req.ip}`,
  message: { error: 'Too many checks in a short time. Wait a moment and try again.', code: 'rate_limited' },
  standardHeaders: true,
  legacyHeaders: false,
});

router.get('/numbers', asyncHandler(ctrl.listNumbers));
router.post('/numbers/explain', explainLimiter, asyncHandler(ctrl.explain));
// REL-1 slice 2 — Phone system status (read-only). Same roles and tenant rules; see controllers/pbxStatusController.js.
router.get('/status', statusLimiter, asyncHandler(getStatus));

export default router;
