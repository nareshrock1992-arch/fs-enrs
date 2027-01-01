import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { getNodeTypes, getSchedules } from '../../controllers/ivrController.js';
import authRoutes       from './auth.js';
import orgRoutes        from './organizations.js';
import contactRoutes    from './contacts.js';
import groupRoutes      from './groups.js';
import ensRoutes        from './ens.js';
import ersRoutes        from './ers.js';
import dashRoutes       from './dashboard.js';
import reportRoutes     from './reports.js';
import userRoutes       from './users.js';
import mediaRoutes      from './media.js';
import settingRoutes    from './settings.js';
import ivrRoutes        from './ivr.js';
import deploymentRoutes from './deployment.js';
import serviceRoutes    from './services.js';
import campaignRoutes   from './campaigns.js';
import gatewayRoutes    from './gateways.js';
import monitoringRoutes   from './monitoring.js';
import mediaLibraryRoutes from './mediaLibrary.js';
import recordingRoutes    from './recordings.js';
import platformConfigRoutes from './platformConfig.js';
import tenantRoutes         from './tenants.js';
import auditRoutes          from './audit.js';
import systemHealthRoutes from './systemHealth.js';
import freeswitchServerRoutes from './freeswitchServer.js';
import phoneRegistrationRoutes from './phoneRegistrations.js';
import securityRoutes from './security.js';
import pbxRoutes from './pbx.js';

const router = Router();

router.use('/auth',          authRoutes);
router.use('/users',         userRoutes);
router.use('/organizations', orgRoutes);
router.use('/contacts',      contactRoutes);
router.use('/groups',        groupRoutes);
router.use('/ens',           ensRoutes);
router.use('/ers',           ersRoutes);
// Phase 3 node-type registry — single source of truth for the IVR builder's
// palette + property forms. Mounted at /ivr (not /ivr/flows) so it's not
// shadowed by ivrRoutes' internal /:uuid param matcher.
router.get('/ivr/node-types', requireAuth, asyncHandler(getNodeTypes));
// fs-cc business-hours schedules for the Check opening hours step (M4c).
router.get('/ivr/schedules',  requireAuth, getSchedules);
router.use('/ivr/flows',     ivrRoutes);
router.use('/deployment',    deploymentRoutes);
router.use('/services',      serviceRoutes);
router.use('/campaigns',     campaignRoutes);
router.use('/dashboard',     dashRoutes);
router.use('/reports',       reportRoutes);
router.use('/media',         mediaRoutes);
router.use('/settings',      settingRoutes);
router.use('/gateways',      gatewayRoutes);
router.use('/monitoring',    monitoringRoutes);
router.use('/media-library', mediaLibraryRoutes);
router.use('/recordings',    recordingRoutes);
router.use('/platform/config', platformConfigRoutes);
router.use('/tenants',         tenantRoutes);
router.use('/audit',           auditRoutes);
router.use('/system-health',   systemHealthRoutes);   // OPS-10, super admins, read-only
router.use('/freeswitch-server', freeswitchServerRoutes); // 0-G1 WP7, super admins
router.use('/phone-registrations', phoneRegistrationRoutes);
router.use('/security',        securityRoutes);       // 0d PR 2: Active sessions (SUPER_ADMIN, ADMIN)
router.use('/pbx',             pbxRoutes);            // PBX REL-1: Numbers, read-only (SUPER_ADMIN, ADMIN)

export default router;
