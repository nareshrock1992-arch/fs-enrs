import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { superAdminOrAdmin } from '../../middleware/rbac.js';
import * as ctrl from '../../controllers/gatewayController.js';

const router = Router();
router.use(requireAuth);

// Listing stays open to every authenticated role of the tenant (ENS/ERS screens pick a
// gateway from it). Changing, deploying or deleting a gateway changes live FreeSWITCH
// configuration and is limited to ADMIN and SUPER_ADMIN (0-G1, owner direction D9).
router.get('/',              ctrl.listGateways);
// D-2: deleted gateways still on FreeSWITCH (before any '/:id' route), and the retry by row id.
router.get('/held',          superAdminOrAdmin, ctrl.listHeldGateways);
router.post('/',             superAdminOrAdmin, ctrl.createGateway);
router.put('/:id',           superAdminOrAdmin, ctrl.updateGateway);
router.delete('/:id',        superAdminOrAdmin, ctrl.deleteGateway);
router.post('/:id/deploy',   superAdminOrAdmin, ctrl.deployGatewayRoute);
router.post('/:id/remove-from-server', superAdminOrAdmin, ctrl.removeFromServerRoute);

export default router;
