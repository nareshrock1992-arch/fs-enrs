// R1 QA gaps (2026-11-29, Agent 4): QA-1 bootstrap protects the CONFIGURED dialplan directory (mutation q1 was not
// caught), QA-2 non-super-admins are refused on every Config Center route (real role check), QA-6 rollback stops when
// the backup cannot be verified. Temporary files only; FreeSWITCH, DB and sign-in are mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const state = vi.hoisted(() => ({ dir: null, file: null }));
const audit = vi.hoisted(() => ({ log: vi.fn(async () => {}), getLog: vi.fn(async () => []) }));
const versions = vi.hoisted(() => ({ createVersion: vi.fn(async () => 1), getVersion: vi.fn() }));
const backups = vi.hoisted(() => ({ backup: vi.fn(async () => '/backups/x'), restore: vi.fn() }));

vi.mock('../../services/eslService.js', () => ({ eslCommand: vi.fn(async () => ''), eslStatus: vi.fn(() => ({})) }));
vi.mock('../../services/freeSwitchPathService.js', () => ({
  fsPathService: { getDialplanDir: () => state.dir, getScriptDir: () => '/fs/scripts', detectDialplanTargetDir: async () => ({ dir: state.dir }) },
}));
vi.mock('../../db/pool.js', () => ({ query: vi.fn(async () => ({ rows: [] })) }));
// Sign-in: role from a test header. The ROLE CHECK (rbac.js) is the real one.
vi.mock('../../middleware/auth.js', () => ({
  requireAuth: (req, res, next) => { req.user = { id: 9, role: req.get('x-test-role') || 'SUPER_ADMIN', tenantId: 7 }; next(); },
}));
vi.mock('../../../platform/configuration/audit/AuditLogger.js', () => ({ auditLogger: audit }));
vi.mock('../../../platform/configuration/history/VersionManager.js', () => ({ versionManager: versions }));
vi.mock('../../../platform/configuration/deploy/BackupManager.js', () => ({ backupManager: backups }));
vi.mock('../../../platform/drivers/FreeSwitchDriver.js', () => ({ FreeSwitchDriver: class {} }));
vi.mock('../../../platform/configuration/providers/index.js', async () => {
  const { DialplanFileProvider } = await import('../../../platform/configuration/providers/DialplanFileProvider.js');
  return {
    registerAll: async (registry) => {
      registry.register(new DialplanFileProvider({
        resolveConfigurationPath: () => state.file, reloadXml: async () => ({ success: true, output: '+OK' }), isConnected: async () => true,
      }, 'default.xml'));
    },
  };
});

// The dialplan directory is configured WITHOUT "dialplan" in its path: only bootstrap's protectDirs() protects it.
const root = mkdtempSync(path.join(tmpdir(), 'r1-qa-'));
state.dir = path.join(root, 'fsconf', 'routes');
state.file = path.join(state.dir, 'default.xml');

const { default: router } = await import('../../routes/v1/platformConfig.js');
const { atomicWriter } = await import('../../../platform/configuration/deploy/AtomicWriter.js');
const { DeploymentManager } = await import('../../../platform/configuration/deploy/DeploymentManager.js');
const { DialplanFileProvider } = await import('../../../platform/configuration/providers/DialplanFileProvider.js');
const { formatMarker } = await import('../../../platform/configuration/ownership/ownership.js');
const { errorHandler } = await import('../../middleware/asyncHandler.js');

const app = express();
app.use(express.json());
app.use('/api/v1/platform/config', router);
app.use(errorHandler);

const CUSTOMER = '<include>\n  <context name="default">\n    <extension name="a">\n      <condition field="destination_number" expression="^1$">\n        <action application="answer"/>\n      </condition>\n    </extension>\n  </context>\n</include>\n';

beforeEach(() => {
  mkdirSync(state.dir, { recursive: true });
  writeFileSync(state.file, CUSTOMER);
  backups.backup.mockReset(); backups.backup.mockResolvedValue('/backups/x');
  versions.createVersion.mockClear(); versions.getVersion.mockReset(); audit.log.mockClear();
});
afterEach(() => rmSync(path.join(root, 'fsconf'), { recursive: true, force: true }));

describe('QA-1 — bootstrap protects the configured dialplan directory (mutation q1)', () => {
  it('after the first Config Center request, the writer refuses an unmarked file there although the path has no "dialplan"', async () => {
    await request(app).get('/api/v1/platform/config/providers');
    const target = path.join(state.dir, 'new.xml');
    const err = await atomicWriter.write(target, '<include/>').catch((e) => e);
    expect(err).toMatchObject({ status: 403, code: 'READ_ONLY_CUSTOMER_FILE' });
    expect(existsSync(target)).toBe(false);
  });
});

describe('QA-2 — the real role check refuses non-super-admins on every Config Center dialplan route', () => {
  it.each(['ADMIN', 'SUPERVISOR', 'OPERATOR', 'VIEWER'])('%s → 403 on GET, deploy, rollback and inspection; file byte-identical; no ownership data', async (role) => {
    const calls = [
      request(app).get('/api/v1/platform/config/dialplan:default').set('x-test-role', role),
      request(app).post('/api/v1/platform/config/dialplan:default/deploy').set('x-test-role', role).send({ changes: [{ op: 'update_context', contextName: 'default' }] }),
      request(app).post('/api/v1/platform/config/dialplan:default/rollback/5').set('x-test-role', role).send({}),
      request(app).get('/api/v1/platform/config/dialplan/inspection').set('x-test-role', role),
    ];
    for (const r of await Promise.all(calls)) {
      expect(r.status).toBe(403);
      expect(JSON.stringify(r.body)).not.toMatch(/ownership|readOnly/);
    }
    expect(readFileSync(state.file, 'utf8')).toBe(CUSTOMER);
    expect(backups.backup).not.toHaveBeenCalled();
  });
});

describe('QA-6 — rollback stops when the backup cannot be verified', () => {
  it('managed file: BACKUP_VERIFY_FAILED → no write, no new version, audited, file byte-identical', async () => {
    const body = '<include>\n  <extension name="enrs_internal_1">\n    <condition field="destination_number" expression="^5000$">\n      <action application="answer"/>\n    </condition>\n  </extension>\n</include>';
    const managed = `${formatMarker({ kind: 'internal', version: '1', generated: 't', body })}\n${body}\n`;
    const file = path.join(state.dir, 'enrs_internal.xml');
    writeFileSync(file, managed);
    const p = new DialplanFileProvider({ resolveConfigurationPath: () => file, reloadXml: vi.fn(async () => ({ success: true })), isConnected: async () => true }, 'enrs_internal.xml');
    versions.getVersion.mockResolvedValue({ id: 5, provider_id: p.id, xml_content: managed.replace('5000', '5001') });
    backups.backup.mockRejectedValueOnce(Object.assign(new Error('Backup verification failed'), { code: 'BACKUP_VERIFY_FAILED' }));
    const err = await new DeploymentManager().rollback(p, 5, { userId: 9 }).catch((e) => e);
    expect(err).toMatchObject({ code: 'BACKUP_VERIFY_FAILED' });
    expect(readFileSync(file, 'utf8')).toBe(managed);
    expect(versions.createVersion).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'rollback', status: 'failed' }));
  });
});
