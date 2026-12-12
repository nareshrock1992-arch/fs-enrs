import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { superAdminOnly } from '../../middleware/rbac.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { systemHealth, FsccUnavailableError } from '../../services/fsccClient.js';

// OPS-10 — System health. Read-only. The checks run in the contact-center server
// (fs-cc), which owns the FreeSWITCH connection; this route passes its answer on, so
// both admin portals show the same result. Server-wide information: super admins only
// (tenant admins do not see the platform's server).
const router = Router();
router.use(requireAuth, superAdminOnly);

// GET /api/v1/system-health[?fresh=1]
router.get('/', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.json(await systemHealth({ fresh: req.query.fresh === '1' }));
  } catch (e) {
    if (!(e instanceof FsccUnavailableError)) throw e;
    // A fixed, short reason only (not_configured / timeout / network / http_NNN).
    res.status(503).json({ error: 'FSCC_UNAVAILABLE', reason: e.reason });
  }
}));

export default router;
