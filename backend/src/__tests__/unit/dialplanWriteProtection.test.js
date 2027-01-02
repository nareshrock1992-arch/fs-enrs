// R1 T5 — complete write protection for dialplan files (R1 review §10.3, paths W1–W6).
// Every path is called DIRECTLY (function level; W1/W2 through DeploymentManager, the code behind the Config Center
// API). Proves: refusal, audit row, file byte-identical. Temporary files only; no FreeSWITCH, no DB.
import { describe, it as baseIt, expect, vi, beforeEach, afterEach } from 'vitest';
import { lockedIt } from '../fixtures/writerLockSession.js';
// PR-E: each test runs inside a FreeSWITCH writer-lock session, as the production callers do.
const it = lockedIt(baseIt);
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const audit = vi.hoisted(() => ({ log: vi.fn(async () => {}) }));
const versions = vi.hoisted(() => ({ createVersion: vi.fn(async () => 1), getVersion: vi.fn() }));
const backups = vi.hoisted(() => ({ backup: vi.fn(async () => '/backups/x'), restore: vi.fn() }));
vi.mock('../../../platform/configuration/audit/AuditLogger.js', () => ({ auditLogger: audit }));
vi.mock('../../../platform/configuration/history/VersionManager.js', () => ({ versionManager: versions }));
vi.mock('../../../platform/configuration/deploy/BackupManager.js', () => ({ backupManager: backups }));
// PR-E: the diagnostics reload button's ESL call is recorded with the writer-lock generation it ran under.
const esl = vi.hoisted(() => ({ sent: [], answer: '+OK [Success]' }));
vi.mock('../../services/eslService.js', async (importOriginal) => ({ ...(await importOriginal()),
  eslStatus: () => ({ connected: true }),
  eslCommand: vi.fn(async (cmd) => { const l = await import('../../services/fsWriterLock.js'); esl.sent.push([cmd, l.currentFsWriterGeneration()]); return esl.answer; }),
}));

const { DeploymentManager } = await import('../../../platform/configuration/deploy/DeploymentManager.js');
const { AtomicWriter } = await import('../../../platform/configuration/deploy/AtomicWriter.js');
const { DialplanFileProvider } = await import('../../../platform/configuration/providers/DialplanFileProvider.js');
const { formatMarker } = await import('../../../platform/configuration/ownership/ownership.js');
const { disableLegacyExtension } = await import('../../services/diagnosticsService.js');

const CUSTOMER = `<include>
  <context name="default">
    <extension name="eavesdrop">
      <condition field="destination_number" expression="^779$">
        <action application="eavesdrop" data="all"/>
      </condition>
    </extension>
  </context>
</include>
`;
const managedBody = '<include>\n  <extension name="enrs_internal_1">\n    <condition field="destination_number" expression="^5000$">\n      <action application="answer"/>\n    </condition>\n  </extension>\n</include>';
const MANAGED = `${formatMarker({ kind: 'internal', version: '1', generated: 't', body: managedBody })}\n${managedBody}\n`;

let root, dialplan;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'r1-wp-'));
  dialplan = path.join(root, 'conf', 'dialplan');
  mkdirSync(path.join(dialplan, 'default'), { recursive: true });
  audit.log.mockClear(); backups.backup.mockClear(); versions.createVersion.mockClear(); versions.getVersion.mockReset();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const driver = (file) => ({
  resolveConfigurationPath: () => file,
  reloadXml: vi.fn(async () => ({ success: true, output: '+OK' })),
  isConnected: async () => true,
});
const changeSome = [{ op: 'update_context', contextName: 'default' }];

describe('W1 — Config Center deploy (DeploymentManager.deploy)', () => {
  it('customer dialplan file: refused 403 before backup/write, audited, file byte-identical', async () => {
    const file = path.join(dialplan, 'default.xml');
    writeFileSync(file, CUSTOMER);
    const p = new DialplanFileProvider(driver(file), 'default.xml');
    const err = await new DeploymentManager().deploy(p, changeSome, { userId: 1 }).catch((e) => e);
    expect(err).toMatchObject({ status: 403, code: 'READ_ONLY_CUSTOMER_FILE' });
    expect(backups.backup).not.toHaveBeenCalled();
    expect(versions.createVersion).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'deploy', status: 'failed', error: expect.stringMatching(/view-only/) }));
    expect(readFileSync(file, 'utf8')).toBe(CUSTOMER);
  });

  it('legacy enrs_ivr.xml is refused too (legacy never grants write permission)', async () => {
    const file = path.join(dialplan, 'default', 'enrs_ivr.xml');
    writeFileSync(file, CUSTOMER);
    const p = new DialplanFileProvider(driver(file), 'default/enrs_ivr.xml');
    const err = await new DeploymentManager().deploy(p, changeSome, {}).catch((e) => e);
    expect(err).toMatchObject({ code: 'READ_ONLY_CUSTOMER_FILE', ownership: expect.objectContaining({ owner: 'enrs-legacy' }) });
    expect(readFileSync(file, 'utf8')).toBe(CUSTOMER);
  });

  it('a managed file passes the ownership step but the generic editor cannot keep its marker → the writer refuses; file unchanged', async () => {
    const file = path.join(dialplan, 'default', 'enrs_internal.xml');
    writeFileSync(file, MANAGED);
    const p = new DialplanFileProvider(driver(file), 'default/enrs_internal.xml');
    const err = await new DeploymentManager().deploy(p, [{ op: 'update_context', contextName: 'default' }], {}).catch((e) => e);
    expect(err).toMatchObject({ code: 'READ_ONLY_CUSTOMER_FILE' });     // managed files change only via the managed workflow (R2)
    expect(readFileSync(file, 'utf8')).toBe(MANAGED);
  });

  it('non-dialplan providers are unchanged by R1 (no ownership step)', async () => {
    const steps = [];
    const dm = new DeploymentManager();
    const provider = { id: 'vars', getFilePath: () => path.join(root, 'conf', 'vars.xml') };
    writeFileSync(provider.getFilePath(), '<include/>');
    // Only the ownership step is under test: call the private check through deploy's first steps by spying parse.
    provider.parse = () => { steps.push('parse'); throw new Error('stop here'); };
    provider.deploymentStrategy = { id: 'x', steps: [] };
    await dm.deploy(provider, [], {}).catch(() => {});
    expect(steps).toEqual(['parse']);                                   // reached parse → no ownership refusal
  });
});

describe('W2 — Config Center rollback (DeploymentManager.rollback)', () => {
  it('customer file: refused before backup/write, audited, byte-identical', async () => {
    const file = path.join(dialplan, 'default.xml');
    writeFileSync(file, CUSTOMER);
    const p = new DialplanFileProvider(driver(file), 'default.xml');
    versions.getVersion.mockResolvedValue({ provider_id: p.id, xml_content: CUSTOMER.replace('779', '780') });
    const err = await new DeploymentManager().rollback(p, 5, {}).catch((e) => e);
    expect(err).toMatchObject({ status: 403, code: 'READ_ONLY_CUSTOMER_FILE' });
    expect(backups.backup).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'rollback', status: 'failed' }));
    expect(readFileSync(file, 'utf8')).toBe(CUSTOMER);
  });
});

describe('W3 — AtomicWriter called directly', () => {
  it('existing customer dialplan file → refused, byte-identical', async () => {
    const file = path.join(dialplan, 'public.xml');
    writeFileSync(file, CUSTOMER);
    await expect(new AtomicWriter().write(file, MANAGED)).rejects.toMatchObject({ code: 'READ_ONLY_CUSTOMER_FILE' });
    expect(readFileSync(file, 'utf8')).toBe(CUSTOMER);
  });

  it('new dialplan file without a valid FS-ENRS marker → refused, nothing created', async () => {
    const file = path.join(dialplan, 'default', 'new.xml');
    await expect(new AtomicWriter().write(file, CUSTOMER)).rejects.toMatchObject({ code: 'READ_ONLY_CUSTOMER_FILE' });
    expect(existsSync(file)).toBe(false);
  });

  it('managed file with managed content → written', async () => {
    const file = path.join(dialplan, 'default', 'enrs_internal.xml');
    await new AtomicWriter().write(file, MANAGED);
    expect(readFileSync(file, 'utf8')).toBe(MANAGED);
    await new AtomicWriter().write(file, MANAGED);                     // overwrite managed with managed: allowed
  });

  it('managed file overwritten with unmarked content → refused (ownership cannot be dropped)', async () => {
    const file = path.join(dialplan, 'default', 'enrs_internal.xml');
    writeFileSync(file, MANAGED);
    await expect(new AtomicWriter().write(file, CUSTOMER)).rejects.toMatchObject({ code: 'READ_ONLY_CUSTOMER_FILE' });
    expect(readFileSync(file, 'utf8')).toBe(MANAGED);
  });

  it('hand-edited managed file (drift) → refused', async () => {
    const file = path.join(dialplan, 'default', 'enrs_internal.xml');
    writeFileSync(file, MANAGED.replace('5000', '5001'));
    await expect(new AtomicWriter().write(file, MANAGED)).rejects.toMatchObject({ code: 'READ_ONLY_CUSTOMER_FILE' });
  });

  it('a configured dialplan directory without "dialplan" in its path is protected too', async () => {
    const custom = path.join(root, 'fsconf', 'dp');
    mkdirSync(custom, { recursive: true });
    const w = new AtomicWriter();
    w.protectDirs([custom]);
    await expect(w.write(path.join(custom, 'x.xml'), CUSTOMER)).rejects.toMatchObject({ code: 'READ_ONLY_CUSTOMER_FILE' });
  });

  it('files outside dialplan directories behave as before (e.g. vars.xml)', async () => {
    const file = path.join(root, 'conf', 'vars.xml');
    await new AtomicWriter().write(file, '<include/>');
    expect(readFileSync(file, 'utf8')).toBe('<include/>');
  });
});

describe('W4 — IVR Diagnostics "disable legacy extension"', () => {
  it('customer file: refused 403, file byte-identical', async () => {
    const dir = path.join(dialplan, 'default');
    const content = '<include>\n  <extension name="old_ivr">\n    <condition field="destination_number" expression="^1234$"/>\n  </extension>\n</include>\n';
    writeFileSync(path.join(dir, 'legacy.xml'), content);
    const err = await disableLegacyExtension(dir, 'legacy.xml', 'old_ivr').catch((e) => e);
    expect(err).toMatchObject({ status: 403, code: 'READ_ONLY_CUSTOMER_FILE', httpBody: expect.objectContaining({ code: 'READ_ONLY_CUSTOMER_FILE' }) });
    expect(readFileSync(path.join(dir, 'legacy.xml'), 'utf8')).toBe(content);
  });

  it('A3 (KF-18): the refusal is audited — actor, operation, target file, reason; file byte-identical', async () => {
    const dir = path.join(dialplan, 'default');
    const content = '<include>\n  <extension name="old_ivr">\n    <condition field="destination_number" expression="^1234$"/>\n  </extension>\n</include>\n';
    writeFileSync(path.join(dir, 'legacy.xml'), content);
    await disableLegacyExtension(dir, 'legacy.xml', 'old_ivr', { userId: 42, tenantId: null }).catch(() => {});
    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({
      userId: 42, tenantId: null,
      providerId: 'diagnostics:disable-legacy-extension', action: 'deploy',
      filePath: path.posix.join(dir, 'legacy.xml'), status: 'failed',
      error: expect.stringMatching(/view-only/),
      newValue: { extension_name: 'old_ivr' },
      deployMeta: expect.objectContaining({ operation: 'diagnostics.disable_legacy_extension', owner: 'customer' }),
    }));
    expect(readFileSync(path.join(dir, 'legacy.xml'), 'utf8')).toBe(content);
  });

  it('A3: not found / already disabled are not audited as refusals (nothing was attempted on the file)', async () => {
    const dir = path.join(dialplan, 'default');
    writeFileSync(path.join(dir, 'x.xml'), '<include/>\n');
    await disableLegacyExtension(dir, 'x.xml', 'missing', { userId: 1 }).catch(() => {});
    expect(audit.log).not.toHaveBeenCalled();
  });
});

describe('A6 — a failed backup stops the deploy before any write', () => {
  it('backup verification failure → no write, no version, audited failure, file unchanged', async () => {
    const file = path.join(root, 'conf', 'vars.xml');
    writeFileSync(file, '<include>old</include>');
    const provider = {
      id: 'vars',
      getFilePath: () => file,
      parse: (raw) => ({ raw }),
      applyChanges: (doc) => doc,
      validate: () => ({ valid: true, errors: [], warnings: [] }),
      serialize: () => '<include>new</include>',
      diff: () => ({}),
      deploymentStrategy: { id: 'x', steps: [] },
    };
    backups.backup.mockRejectedValueOnce(Object.assign(new Error('Backup verification failed'), { code: 'BACKUP_VERIFY_FAILED' }));
    const err = await new DeploymentManager().deploy(provider, [{ key: 'a' }], {}).catch((e) => e);
    expect(err).toMatchObject({ code: 'BACKUP_VERIFY_FAILED' });
    expect(readFileSync(file, 'utf8')).toBe('<include>old</include>');
    expect(versions.createVersion).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', error: 'Backup verification failed' }));
  });
});

describe('W5/W6 — pipelines that stay unchanged (source checks)', () => {
  const src = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

  it('W5: the IVR pipeline writes only enrs_ivr.xml in the dialplan target (plus its Lua executor in scripts)', () => {
    const s = src('../../services/deploymentEngine.js');
    const dialplanJoins = [...s.matchAll(/path\.posix\.join\(dialplanTargetDir,\s*'([^']+)'\)/g)].map((m) => m[1]);
    expect(dialplanJoins).toEqual(['enrs_ivr.xml']);
  });

  it('W6: gateway files stay inside sip_profiles/external/<name>.xml', () => {
    // D-2: the path helper moved to gatewayRuntime.js (shared by deploy and the removal of a deleted gateway).
    const s = src('../../services/gatewayRuntime.js');
    expect(s).toMatch(/path\.posix\.join\(fsPathService\.getSipProfileDir\(\),\s*'external',\s*`\$\{name\}\.xml`\)/);
  });
});

// PR-E: the Config Center deploy / rollback and the diagnostics reload button take the shared writer lock themselves
// (these tests run WITHOUT a test session: baseIt).
describe('PR-E: Config Center and the diagnostics reload take the shared FreeSWITCH writer lock', () => {
  baseIt('DeploymentManager.deploy and .rollback run their whole pipeline inside a lock session, released afterwards', async () => {
    const lock = await import('../../services/fsWriterLock.js');
    const seen = [];
    const provider = { id: 'vars', getFilePath: () => path.join(root, 'conf', 'vars.xml'),
      parse: () => { seen.push(lock.currentFsWriterGeneration()); throw new Error('stop here'); }, deploymentStrategy: { id: 'x', steps: [] } };
    writeFileSync(provider.getFilePath(), '<include/>');
    await new DeploymentManager().deploy(provider, [], {}).catch(() => {});
    versions.getVersion.mockImplementationOnce(async () => { seen.push(lock.currentFsWriterGeneration()); throw new Error('stop here'); });
    await new DeploymentManager().rollback(provider, 5, {}).catch(() => {});
    expect(seen).toHaveLength(2);
    expect(seen.every((g) => Number.isInteger(g) && g > 0)).toBe(true);
    expect(seen[1]).toBeGreaterThan(seen[0]);                      // two sessions, one per action
    expect(lock.currentFsWriterGeneration()).toBeNull();
    expect(() => lock.fenceMutation()).toThrow(lock.LockRequiredError);
  });

  baseIt('the diagnostics "reload XML" button sends reloadxml inside a lock session', async () => {
    const { reloadXml } = await import('../../services/diagnosticsService.js');
    esl.sent.length = 0;
    await reloadXml();
    expect(esl.sent).toHaveLength(1);
    expect(esl.sent[0][0]).toBe('reloadxml');
    expect(esl.sent[0][1]).toBeGreaterThan(0);
  });

  baseIt('review fix: the reload button uses the strict check — "+OK [error near line …]" is a failure', async () => {
    const { reloadXml } = await import('../../services/diagnosticsService.js');
    esl.answer = '+OK [error near line 12]: unclosed tag\n';
    try {
      await expect(reloadXml()).rejects.toMatchObject({ status: 502, message: expect.stringContaining('error near line 12') });
      esl.answer = '-ERR no reply';
      await expect(reloadXml()).rejects.toMatchObject({ status: 502 });
      esl.answer = '+OK [Success]\n';
      await expect(reloadXml()).resolves.toBe('+OK [Success]\n');
    } finally { esl.answer = '+OK [Success]'; }
  });

  baseIt('review fix: "disable legacy extension" reads and writes in one lock section, via temp + fsync + rename (mode kept, no temp left)', async () => {
    const lock = await import('../../services/fsWriterLock.js');
    const dir = path.join(dialplan, 'default');
    const file = path.join(dir, 'enrs_internal.xml');
    writeFileSync(file, MANAGED, { mode: 0o640 });
    const before = statSync(file);
    const seen = [];
    const fsm = await import('fs');
    const orig = fsm.promises.readFile;
    const spy = vi.spyOn(fsm.promises, 'readFile').mockImplementation(async (...a) => {
      if (String(a[0]).endsWith('enrs_internal.xml')) seen.push(lock.currentFsWriterGeneration());
      return orig.apply(fsm.promises, a);
    });
    try {
      const r = await disableLegacyExtension(dir, 'enrs_internal.xml', 'enrs_internal_1', { userId: 5 });
      expect(r).toMatchObject({ disabled: true });
    } finally { spy.mockRestore(); }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((g) => g > 0)).toBe(true);                           // the read ran inside the lock
    const after = statSync(file);
    expect(after.ino).not.toBe(before.ino);                                 // replaced by rename, not written in place
    expect(after.mode & 0o777).toBe(0o640);
    expect(readFileSync(file, 'utf8')).toContain('<!-- DISABLED by ENRS Diagnostics');
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ status: 'success', userId: 5 }));
  });

  baseIt('FS-CC holds the lock: the Config Center deploy is refused before anything is read, and audited', async () => {
    const lock = await import('../../services/fsWriterLock.js');
    const lockDir = process.env.FS_WRITER_LOCK_DIR;
    const { spawn } = await import('child_process');
    const holder = spawn('sh', ['-c', 'exec 9>>"$1"; flock -x 9; exec sleep 30', 'holder', `${lockDir}/.fs-writer.lock`], { stdio: 'ignore' });   // one process: the kill frees the lock
    try {
      await new Promise((r) => setTimeout(r, 300));
      writeFileSync(`${lockDir}/.fs-writer.owner.json`, JSON.stringify({ v: 1, product: 'fs-cc', purpose: 'queue export', acquired_at: new Date().toISOString() }));
      const saved = { ...lock.lockLimits };
      Object.assign(lock.lockLimits, { waitMs: 400, retryMinMs: 20, retryMaxMs: 40 });
      const provider = { id: 'vars', getFilePath: () => path.join(root, 'conf', 'vars.xml'), parse: vi.fn(), deploymentStrategy: { id: 'x', steps: [] } };
      audit.log.mockClear();
      try {
        const err = await new DeploymentManager().deploy(provider, [], { userId: 3 }).catch((e) => e);
        expect(err).toMatchObject({ status: 409, code: 'FS_WRITER_LOCK_BUSY', message: expect.stringContaining('FS-CC (queue export)') });
        expect(provider.parse).not.toHaveBeenCalled();
        expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'deploy', status: 'failed', userId: 3 }));
        esl.sent.length = 0;
        const { reloadXml } = await import('../../services/diagnosticsService.js');
        await expect(reloadXml()).rejects.toMatchObject({ code: 'FS_WRITER_LOCK_BUSY' });
        expect(esl.sent).toEqual([]);
        // disable-legacy-extension: refused before the file is read, audited as a failure, file unchanged
        const dir = path.join(dialplan, 'default');
        writeFileSync(path.join(dir, 'enrs_internal.xml'), MANAGED);
        audit.log.mockClear();
        await expect(disableLegacyExtension(dir, 'enrs_internal.xml', 'enrs_internal_1', { userId: 9 })).rejects.toMatchObject({ code: 'FS_WRITER_LOCK_BUSY' });
        expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', userId: 9, error: expect.stringContaining('FS-CC (queue export)') }));
        expect(readFileSync(path.join(dir, 'enrs_internal.xml'), 'utf8')).toBe(MANAGED);
      } finally { Object.assign(lock.lockLimits, saved); }
    } finally { holder.kill('SIGKILL'); await new Promise((r) => holder.on('exit', r)); rmSync(`${lockDir}/.fs-writer.owner.json`, { force: true }); }
  });
});
