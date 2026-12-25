// R1 T5 — complete write protection for dialplan files (R1 review §10.3, paths W1–W6).
// Every path is called DIRECTLY (function level; W1/W2 through DeploymentManager, the code behind the Config Center
// API). Proves: refusal, audit row, file byte-identical. Temporary files only; no FreeSWITCH, no DB.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const audit = vi.hoisted(() => ({ log: vi.fn(async () => {}) }));
const versions = vi.hoisted(() => ({ createVersion: vi.fn(async () => 1), getVersion: vi.fn() }));
const backups = vi.hoisted(() => ({ backup: vi.fn(async () => '/backups/x'), restore: vi.fn() }));
vi.mock('../../../platform/configuration/audit/AuditLogger.js', () => ({ auditLogger: audit }));
vi.mock('../../../platform/configuration/history/VersionManager.js', () => ({ versionManager: versions }));
vi.mock('../../../platform/configuration/deploy/BackupManager.js', () => ({ backupManager: backups }));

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
