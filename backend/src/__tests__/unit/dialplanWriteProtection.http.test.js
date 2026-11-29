// R1 T5 (checkpoint 2026-11-29, P7) — the write refusals over HTTP, through the REAL routes and the REAL error
// handler: Config Center deploy and rollback (platformConfig router → ConfigurationManager → DeploymentManager) and
// IVR Diagnostics "disable legacy extension" (deploymentController → diagnosticsService). Also the auto-restore path
// (BackupManager.restore → AtomicWriter). Temporary files only; FreeSWITCH, DB and auth are mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const state = vi.hoisted(() => ({ file: null, dir: null }));
const audit = vi.hoisted(() => ({ log: vi.fn(async () => {}), getLog: vi.fn(async () => []) }));
const versions = vi.hoisted(() => ({ createVersion: vi.fn(async () => 1), getVersion: vi.fn() }));
const backups = vi.hoisted(() => ({ backup: vi.fn(async () => '/backups/x'), restore: vi.fn() }));

vi.mock('../../services/eslService.js', () => ({ eslCommand: vi.fn(async () => ''), eslStatus: vi.fn(() => ({})) }));
vi.mock('../../services/freeSwitchPathService.js', () => ({
  fsPathService: {
    getDialplanDir: () => state.dir, getScriptDir: () => '/fs/scripts',
    detectDialplanTargetDir: async () => ({ dir: state.dir }),
  },
}));
vi.mock('../../db/pool.js', () => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock('../../middleware/auth.js', () => ({
  requireAuth: (req, res, next) => { req.user = { id: 1, role: 'SUPER_ADMIN', tenantId: null }; next(); },
}));
vi.mock('../../middleware/rbac.js', () => ({ superAdminOnly: (req, res, next) => next() }));
vi.mock('../../../platform/configuration/audit/AuditLogger.js', () => ({ auditLogger: audit }));
vi.mock('../../../platform/configuration/history/VersionManager.js', () => ({ versionManager: versions }));
vi.mock('../../../platform/configuration/deploy/BackupManager.js', () => ({ backupManager: backups }));
vi.mock('../../../platform/drivers/FreeSwitchDriver.js', () => ({ FreeSwitchDriver: class {} }));
vi.mock('../../../platform/configuration/providers/index.js', async () => {
  const { DialplanFileProvider } = await import('../../../platform/configuration/providers/DialplanFileProvider.js');
  return {
    registerAll: async (registry) => {
      registry.register(new DialplanFileProvider({
        resolveConfigurationPath: () => state.file,
        reloadXml: async () => ({ success: true, output: '+OK' }),
        isConnected: async () => true,
      }, 'default.xml'));
    },
  };
});
// deploymentController pulls in the IVR and media pipelines; they are not under test here.
vi.mock('../../services/deploymentEngine.js', () => ({ deployFlow: vi.fn(), redeployAll: vi.fn(), getDeploymentHistory: vi.fn(), previewDeployment: vi.fn() }));
vi.mock('../../services/mediaDependencyService.js', () => ({
  deleteMediaSafely: vi.fn(), DependencyCheckError: class extends Error {}, blockedDeleteBody: vi.fn(), dependencyFailureBody: vi.fn(),
  deployMediaLocked: vi.fn(), importScannedFileLocked: vi.fn(), mediaGuardErrorResponse: vi.fn(),
}));

const { default: configRouter } = await import('../../routes/v1/platformConfig.js');
const { disableLegacyExtensionRoute } = await import('../../controllers/deploymentController.js');
const { errorHandler } = await import('../../middleware/asyncHandler.js');

const app = express();
app.use(express.json());
app.use('/api/v1/platform/config', configRouter);
// Same as routes/v1/deployment.js: router.use(requireAuth) + superAdminOnly before the handler.
const { requireAuth } = await import('../../middleware/auth.js');
app.post('/api/v1/deployment/diagnostics/disable-legacy-extension', requireAuth, disableLegacyExtensionRoute);
app.use(errorHandler);

const CUSTOMER = '<include>\n  <context name="default">\n    <extension name="eavesdrop">\n      <condition field="destination_number" expression="^779$">\n        <action application="eavesdrop" data="all"/>\n      </condition>\n    </extension>\n  </context>\n</include>\n';

let root;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'r1-http-'));
  state.dir = path.join(root, 'conf', 'dialplan');
  mkdirSync(state.dir, { recursive: true });
  state.file = path.join(state.dir, 'default.xml');
  writeFileSync(state.file, CUSTOMER);
  backups.backup.mockClear(); versions.createVersion.mockClear(); versions.getVersion.mockReset(); audit.log.mockClear();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const body403 = { code: 'READ_ONLY_CUSTOMER_FILE', owner: 'customer', error: expect.stringMatching(/view-only/) };

describe('HTTP — refusals reach the admin as 403 with a plain reason; file byte-identical', () => {
  it('GET shows the customer file as view-only', async () => {
    const r = await request(app).get('/api/v1/platform/config/dialplan:default');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ readOnly: true, ownership: { owner: 'customer' } });
  });

  it('W1 POST deploy → 403', async () => {
    const r = await request(app).post('/api/v1/platform/config/dialplan:default/deploy')
      .send({ changes: [{ op: 'update_context', contextName: 'default' }], reason: 't' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject(body403);
    expect(backups.backup).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ userId: 1, providerId: 'dialplan:default', action: 'deploy', status: 'failed' }));
    expect(readFileSync(state.file, 'utf8')).toBe(CUSTOMER);
  });

  it('W2 POST rollback → 403', async () => {
    versions.getVersion.mockResolvedValue({ id: 5, provider_id: 'dialplan:default', xml_content: CUSTOMER.replace('779', '780') });
    const r = await request(app).post('/api/v1/platform/config/dialplan:default/rollback/5').send({ reason: 't' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject(body403);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ userId: 1, providerId: 'dialplan:default', action: 'rollback', status: 'failed' }));
    expect(readFileSync(state.file, 'utf8')).toBe(CUSTOMER);
  });

  it('W4 POST disable-legacy-extension → 403', async () => {
    const r = await request(app).post('/api/v1/deployment/diagnostics/disable-legacy-extension')
      .send({ file: 'default.xml', extension_name: 'eavesdrop' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject(body403);
    // A3 (KF-18): audited with the signed-in actor, like deploy and rollback
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({
      userId: 1, tenantId: null, providerId: 'diagnostics:disable-legacy-extension', action: 'deploy', status: 'failed',
      filePath: expect.stringMatching(/default.xml$/), error: expect.stringMatching(/view-only/),
    }));
    expect(readFileSync(state.file, 'utf8')).toBe(CUSTOMER);
  });
});

describe('auto-restore path (BackupManager.restore → AtomicWriter) is guarded too', () => {
  it('restoring an unmarked backup over a customer dialplan file is refused; file byte-identical', async () => {
    const { BackupManager } = await vi.importActual('../../../platform/configuration/deploy/BackupManager.js');
    const backupFile = path.join(root, 'backup-default.xml');
    writeFileSync(backupFile, CUSTOMER.replace('779', '781'));
    const err = await new BackupManager().restore(backupFile, state.file).catch((e) => e);
    expect(err).toMatchObject({ status: 403, code: 'READ_ONLY_CUSTOMER_FILE' });
    expect(readFileSync(state.file, 'utf8')).toBe(CUSTOMER);
  });
});
