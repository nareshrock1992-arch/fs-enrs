import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { superAdminOnly } from '../../middleware/rbac.js';
import * as ctrl from '../../controllers/fsServerController.js';

// The FreeSWITCH server is shared by every tenant, so only SUPER_ADMIN sees or changes it (0-G1, WP7).
const router = Router();
router.use(requireAuth, superAdminOnly);

router.get('/',                  ctrl.getServer);
router.put('/',                  ctrl.putServer);
router.post('/grants',           ctrl.addGrant);
router.delete('/grants/:id',     ctrl.revokeGrant);
router.get('/inventory',         ctrl.getInventory);
router.post('/adopt',            ctrl.adopt);

export default router;
