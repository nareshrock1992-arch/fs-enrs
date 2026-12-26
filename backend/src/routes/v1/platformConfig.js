/**
 * Platform Configuration Routes
 * Base: /api/v1/platform/config
 *
 * All endpoints require ADMIN role — configuration changes have system-wide impact.
 *
 * Bootstraps the framework on first import:
 *   1. Constructs the FreeSwitchDriver (wraps existing ESL + path services)
 *   2. Registers all active providers
 *   3. Creates the ConfigurationManager singleton
 */
import { Router }    from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { superAdminOnly } from '../../middleware/rbac.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';

import { FreeSwitchDriver }     from '../../../platform/drivers/FreeSwitchDriver.js';
import { ProviderRegistry }     from '../../../platform/configuration/ProviderRegistry.js';
import { ConfigurationManager } from '../../../platform/configuration/ConfigurationManager.js';
import { registerAll }          from '../../../platform/configuration/providers/index.js';
import { PlatformHealthChecker } from '../../../platform/health/PlatformHealthChecker.js';
import { DialplanInspector }    from '../../../platform/configuration/inspector/DialplanInspector.js';
import { classifyFile, OWNER }  from '../../../platform/configuration/ownership/ownership.js';
import { maskDeep }             from '../../../platform/configuration/secrets/secretFields.js';
import { loadTenantGatewayNames, hasGatewayMarker } from '../../../platform/configuration/secrets/tenantGatewayNames.js';
import { atomicWriter }         from '../../../platform/configuration/deploy/AtomicWriter.js';
import { query }                from '../../db/pool.js';
import { readFile }             from 'fs/promises';
import { config }               from '../../config/index.js';

// ── Lazy service imports (already singletons loaded at boot) ──────────────────
// Use dynamic import to guarantee services are fully initialized before we
// build the driver. The router module is imported after server boot completes.
let _manager     = null;
let _driver      = null;
let _pathService = null;

async function bootstrap() {
  if (_manager) return;

  const [eslMod, pathMod] = await Promise.all([
    import('../../services/eslService.js'),
    import('../../services/freeSwitchPathService.js'),
  ]);

  _driver      = new FreeSwitchDriver(eslMod, pathMod.fsPathService);
  _pathService = pathMod.fsPathService;
  // R1 T5: the writer refuses non-managed files in the dialplan directory, wherever it is configured.
  atomicWriter.protectDirs([pathMod.fsPathService.getDialplanDir()]);
  // D4-e: new files Config Center creates get the FreeSWITCH group (FS_GID) and mode 0640, like 0-G1 gateway files.
  atomicWriter.setFileGroup(config.fs?.fsGid ?? null);

  const registry = new ProviderRegistry();
  await registerAll(registry, _driver);

  _manager = new ConfigurationManager(registry);
}

async function getManager() {
  await bootstrap();
  return _manager;
}

async function getHealthChecker() {
  await bootstrap();
  return new PlatformHealthChecker(_driver, _pathService, {
    versionStats: async () => {
      const { rows } = await query(`SELECT COUNT(*)::int AS count, MAX(deployed_at) AS latest FROM config_versions`);
      return { count: rows[0]?.count ?? 0, latest: rows[0]?.latest ? new Date(rows[0].latest).toISOString() : null };
    },
  });
}

// ── Router ────────────────────────────────────────────────────────────────────

const router = Router();

// SIPCommunication configuration is one set of files shared by every tenant, and can hold
// credentials: platform administrators only, for reading as well as for changes.
const auth = [requireAuth, superAdminOnly];

// GET /platform/config/providers — list all registered providers
router.get('/providers', ...auth, asyncHandler(async (req, res) => {
  const mgr = await getManager();
  res.json({ providers: mgr.listProviders() });
}));

// GET /platform/config/audit — global audit log
router.get('/audit', ...auth, asyncHandler(async (req, res) => {
  const mgr    = await getManager();
  const limit  = Math.min(Number(req.query.limit)  || 100, 500);
  const offset = Number(req.query.offset) || 0;
  const rows   = await mgr.getAuditLog(null, { tenantId: req.user.tenantId, limit, offset });
  res.json({ audit: rows, limit, offset });
}));

// GET /platform/config/status — platform health check (always HTTP 200)
// MUST be registered before router.param('providerId') to avoid "status" being
// treated as a providerId.
router.get('/status', ...auth, asyncHandler(async (req, res) => {
  const checker = await getHealthChecker();
  const [health, fsVersion] = await Promise.all([
    checker.check(),
    _driver.getFreeSwitchVersion(),
  ]);
  res.json({ ...health, freeSwitchVersion: fsVersion });
}));

// GET /platform/config/summary — dashboard aggregate (always HTTP 200)
// MUST be registered before router.param('providerId').
router.get('/summary', ...auth, asyncHandler(async (req, res) => {
  const mgr = await getManager();
  const [summary, validation] = await Promise.all([
    mgr.getSummary(req.user.tenantId),
    mgr.getValidationSummary(req.user.tenantId),
  ]);
  res.json({ ...summary, validation });
}));

// GET /platform/config/dialplan/inspection — READ-ONLY inspection of the live dialplan (R1 T3).
// Who owns each entry, which entries run call-listening/takeover applications, and whether the inspection is
// complete. Sends only allow-listed read commands to FreeSWITCH; never writes. Platform administrators only.
// MUST be registered before router.param('providerId').
router.get('/dialplan/inspection', ...auth, asyncHandler(async (req, res) => {
  const [eslMod, pathMod] = await Promise.all([
    import('../../services/eslService.js'),
    import('../../services/freeSwitchPathService.js'),
  ]);
  const inspector = new DialplanInspector({
    command: (cmd) => eslMod.eslCommand(cmd, 20_000),
    readFile: (p) => readFile(p, 'utf8'),
    scriptDir: pathMod.fsPathService.getScriptDir(),
    loadGeneratedNames,
    // A script missing here proves nothing when FreeSWITCH runs on another host (checkpoint I1).
    scriptsLocal: isLocalHost(config.esl.host),
  });
  res.set('Cache-Control', 'no-store');
  // D4: application data (dial strings) can carry {sip_auth_password=…}: masked like every Config Center output.
  res.json(maskDeep(await inspector.inspect(), null));
}));

/** True when the ESL host is this machine (loopback address). */
export function isLocalHost(host) {
  return /^(localhost|127\.\d+\.\d+\.\d+|::1|\[::1\])$/i.test(String(host ?? '').trim());
}

/** Names of the dialplan entries FS-ENRS really generated (enrs_ivr_<bound number>). */
export async function loadGeneratedNames(q = query) {
  const { rows } = await q(
    `SELECT number FROM emergency_numbers
      WHERE deleted_at IS NULL AND is_active = true AND ivr_flow_id IS NOT NULL`
  );
  return new Set(rows.map((r) => `enrs_ivr_${r.number}`));
}

// ── Provider-specific routes ──────────────────────────────────────────────────

// Validate providerId before it reaches any handler.
router.param('providerId', async (req, res, next, id) => {
  try {
    const mgr = await getManager();
    mgr.getProvider(id); // throws 404 if not registered
    req._configMgr = mgr;
    next();
  } catch (err) {
    next(err);
  }
});

// GET /platform/config/:providerId — read + parse current file
router.get('/:providerId', ...auth, asyncHandler(async (req, res) => {
  const result = await req._configMgr.read(
    req.params.providerId,
    { userId: req.user.id, tenantId: req.user.tenantId }
  );
  // R1 T5: dialplan files report who owns them. Customer, sample, legacy and FS-CC files are view-only; the
  // backend enforces this on every write path — this field only lets the UI explain it.
  if (req.params.providerId.startsWith('dialplan:')) {
    const raw = await readFile(result.filePath, 'utf8');
    const entries = (result.entries || []).filter((n) => n.type === 'extension' && n.enabled !== false);
    const c = classifyFile(result.filePath, raw, { entries });
    result.ownership = { owner: c.owner, reason: c.reason, drift: Boolean(c.drift) };
    result.readOnly = !c.writable;
  }
  // D4-d: the file of a tenant SIP gateway is view-only here (the Gateways module writes it). Deploy and rollback
  // refuse it on the backend; this field only lets the UI explain it.
  if (req.params.providerId.startsWith('gateway:')) {
    const raw = await readFile(result.filePath, 'utf8');
    let names = null;
    try { names = await loadTenantGatewayNames(); } catch { names = null; }
    const c = classifyFile(result.filePath, raw, { gatewayNames: names ?? new Set() });
    const managed = names === null || c.owner === OWNER.ENRS_LEGACY || hasGatewayMarker(raw);
    result.ownership = managed
      ? { owner: OWNER.ENRS_LEGACY, reason: 'file of a tenant SIP gateway: change it on the Gateways screen', drift: false }
      : { owner: OWNER.CUSTOMER, reason: 'gateway file that the Gateways module does not manage', drift: false };
    result.readOnly = managed;
  }
  res.set('Cache-Control', 'no-store');
  res.json(result);
}));

// POST /platform/config/:providerId/preview — preview changes (no write)
router.post('/:providerId/preview', ...auth, asyncHandler(async (req, res) => {
  const { changes = [], expectedChecksum } = req.body;
  if (!Array.isArray(changes) || changes.length === 0) {
    return res.status(400).json({ error: 'changes must be a non-empty array' });
  }
  const result = await req._configMgr.preview(
    req.params.providerId,
    changes,
    { userId: req.user.id, tenantId: req.user.tenantId, expectedChecksum }
  );
  res.json(result);
}));

// POST /platform/config/:providerId/deploy — full deploy pipeline
router.post('/:providerId/deploy', ...auth, asyncHandler(async (req, res) => {
  const { changes = [], reason, expectedChecksum } = req.body;
  if (!Array.isArray(changes) || changes.length === 0) {
    return res.status(400).json({ error: 'changes must be a non-empty array' });
  }
  const result = await req._configMgr.deploy(
    req.params.providerId,
    changes,
    { userId: req.user.id, tenantId: req.user.tenantId, reason, expectedChecksum }
  );
  res.json(result);
}));

// POST /platform/config/:providerId/rollback/:versionId
router.post('/:providerId/rollback/:versionId', ...auth, asyncHandler(async (req, res) => {
  const versionId = Number(req.params.versionId);
  if (!Number.isInteger(versionId) || versionId < 1) {
    return res.status(400).json({ error: 'versionId must be a positive integer' });
  }
  const { reason } = req.body;
  const result = await req._configMgr.rollback(
    req.params.providerId,
    versionId,
    { userId: req.user.id, tenantId: req.user.tenantId, reason }
  );
  res.json(result);
}));

// GET /platform/config/:providerId/history
router.get('/:providerId/history', ...auth, asyncHandler(async (req, res) => {
  const limit  = Math.min(Number(req.query.limit)  || 20, 100);
  const offset = Number(req.query.offset) || 0;
  const rows   = await req._configMgr.getHistory(
    req.params.providerId,
    { limit, offset, tenantId: req.user.tenantId }
  );
  res.json({ versions: rows, limit, offset });
}));

// GET /platform/config/:providerId/history/:v1/diff/:v2
router.get('/:providerId/history/:v1/diff/:v2', ...auth, asyncHandler(async (req, res) => {
  const v1 = Number(req.params.v1);
  const v2 = Number(req.params.v2);
  if (!Number.isInteger(v1) || !Number.isInteger(v2)) {
    return res.status(400).json({ error: 'Version IDs must be integers' });
  }
  const result = await req._configMgr.diffVersions(v1, v2, req.user.tenantId);
  res.json(result);
}));

// GET /platform/config/:providerId/audit
router.get('/:providerId/audit', ...auth, asyncHandler(async (req, res) => {
  const limit  = Math.min(Number(req.query.limit)  || 50, 500);
  const offset = Number(req.query.offset) || 0;
  const rows   = await req._configMgr.getAuditLog(
    req.params.providerId,
    { limit, offset, tenantId: req.user.tenantId }
  );
  res.json({ audit: rows, limit, offset });
}));

export default router;
