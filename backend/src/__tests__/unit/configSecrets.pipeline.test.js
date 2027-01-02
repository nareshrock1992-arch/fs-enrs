// D4 — secrets in Config Center, end to end through the REAL routes, ConfigurationManager, DeploymentManager,
// VersionManager, AuditLogger, AtomicWriter and BackupManager (plan enrs-d4-config-center-secrets.md §3 criteria
// 1–7). The database is an in-memory stand-in for config_versions / config_audit_log / sip_gateways; FreeSWITCH and
// auth are mocked; files live in a temp folder; the key is generated for this run. Dummy secrets only.
import { describe, it as baseIt, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { lockedIt } from '../fixtures/writerLockSession.js';
// PR-E: each test runs inside a FreeSWITCH writer-lock session, as the production callers do.
const it = lockedIt(baseIt);
import express from 'express';
import request from 'supertest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, statSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createHash, randomBytes } from 'crypto';
import { SAMPLES } from '../fixtures/configSecrets/samples.js';

const db = vi.hoisted(() => ({ versions: [], audits: [], gateways: [], seq: { v: 0, a: 0 }, sql: [] }));
const state = vi.hoisted(() => ({ conf: null, reloadOutput: { success: true, output: '+OK [Success]' } }));

function answer(sql, params = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  db.sql.push(s);
  const json = (v) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);
  if (/^SET LOCAL/.test(s)) return { rows: [] };
  if (/^UPDATE config_versions SET is_active = false/.test(s)) {
    db.versions.filter((r) => r.provider_id === params[0] && r.tenant_id === params[1] && r.is_active).forEach((r) => { r.is_active = false; });
    return { rows: [] };
  }
  if (/^SELECT COALESCE\(MAX\(version_num\)/.test(s)) {
    const n = db.versions.filter((r) => r.provider_id === params[0] && r.tenant_id === params[1]).reduce((m, r) => Math.max(m, r.version_num), 0);
    return { rows: [{ max_ver: n }] };
  }
  if (/^INSERT INTO config_versions/.test(s)) {
    const [tenant_id, provider_id, file_path, version_num, xml_content, checksum, deployed_by, reason, backup_path,
      diff_summary, changed_keys, deploy_meta, content_format] = params;
    const id = ++db.seq.v;
    db.versions.push({ id, tenant_id, provider_id, file_path, version_num, xml_content, checksum, deployed_by, reason,
      is_active: true, backup_path, diff_summary, changed_keys: json(changed_keys), deploy_meta: json(deploy_meta),
      content_format, xml_content_enc: null, deployed_at: new Date(Date.now() + id) });
    return { rows: [{ id }] };
  }
  const upd = /^UPDATE (config_versions|config_audit_log) SET (.+) WHERE id = \$1$/.exec(s);
  if (upd) {
    const table = upd[1] === 'config_versions' ? db.versions : db.audits;
    const row = table.find((r) => r.id === params[0]);
    for (const part of upd[2].split(', ')) {
      const m = /^(\w+) = \$(\d+)(::\w+)?$/.exec(part);
      const v = params[Number(m[2]) - 1];
      row[m[1]] = m[3] === '::jsonb' ? json(v) : v;
    }
    return { rows: [] };
  }
  if (/^SELECT cv\.id, cv\.provider_id/.test(s)) {
    return { rows: db.versions.filter((r) => r.provider_id === params[0] && r.tenant_id === params[1])
      .sort((a, b) => b.deployed_at - a.deployed_at)
      .map((r) => ({ ...r, enc_key_id: r.xml_content_enc ? r.xml_content_enc.split(':')[1] ?? '' : null, has_mask: String(r.xml_content).includes('••••') })) };
  }
  if (/^SELECT cv\.\*/.test(s)) return { rows: db.versions.filter((r) => r.id === params[0] && r.tenant_id === params[1]).map((r) => ({ ...r })) };
  if (/^SELECT id, provider_id, version_num, deployed_at, checksum, content_format, is_active FROM config_versions/.test(s)) {
    const r = db.versions.find((x) => x.provider_id === params[0] && x.tenant_id === params[1] && x.is_active);
    return { rows: r ? [{ id: r.id, provider_id: r.provider_id, version_num: r.version_num, deployed_at: r.deployed_at,
      checksum: r.checksum, content_format: r.content_format, is_active: r.is_active }] : [] };
  }
  if (/^INSERT INTO config_audit_log/.test(s)) {
    const [tenant_id, user_id, provider_id, action, file_path, version_id, old_value, new_value, status, error,
      duration_ms, backup_path, deploy_meta] = params;
    db.audits.push({ id: ++db.seq.a, tenant_id, user_id, provider_id, action, file_path, version_id, old_value: json(old_value),
      new_value: json(new_value), status, error, duration_ms, backup_path, deploy_meta: json(deploy_meta), performed_at: new Date() });
    return { rows: [] };
  }
  if (/^SELECT al\.\*/.test(s)) {
    return { rows: (/al\.provider_id = \$1/.test(s) ? db.audits.filter((r) => r.provider_id === params[0]) : db.audits).map((r) => ({ ...r })) };
  }
  if (/^SELECT name FROM sip_gateways/.test(s)) {
    if (state.gatewayNamesFail) throw new Error('db down');
    return { rows: db.gateways.map((name) => ({ name })) };
  }
  if (/^SELECT MAX\(version\) AS v FROM schema_migrations/.test(s)) return { rows: [{ v: '060_config_versions_secrets.sql' }] };
  if (/^SELECT id FROM config_versions WHERE content_format IS NULL/.test(s)) {
    const rekey = /masked\+enc-v1/.test(s);
    return { rows: db.versions.filter((r) => r.content_format == null || r.content_format === 'legacy-plain'
      || (rekey && r.content_format === 'masked+enc-v1')).map((r) => ({ id: r.id })) };
  }
  if (/^SELECT id, tenant_id, provider_id, xml_content, xml_content_enc/.test(s)) return { rows: db.versions.filter((r) => r.id === params[0]).map((r) => ({ ...r })) };
  if (/^SELECT id FROM config_audit_log/.test(s)) {
    return { rows: db.audits.filter((r) => ['deploy', 'rollback', 'preview'].includes(r.action)
      && (r.deploy_meta != null || r.error != null || r.old_value != null || r.new_value != null)).map((r) => ({ id: r.id })) };
  }
  if (/^SELECT id, provider_id, version_id, deploy_meta, old_value, new_value, error\s+FROM config_audit_log/.test(s)) {
    return { rows: db.audits.filter((r) => r.id === params[0]).map((r) => ({ ...r })) };
  }
  if (/^SELECT id, tenant_id, xml_content, xml_content_enc, content_format FROM config_versions WHERE id = \$1/.test(s)) {
    return { rows: db.versions.filter((r) => r.id === params[0]).map((r) => ({ ...r })) };
  }
  if (/^SELECT count\(\*\)::int AS n FROM config_versions/.test(s)) {
    return { rows: [{ n: db.versions.filter((r) => r.content_format === 'masked+enc-v1' && r.xml_content_enc && r.xml_content_enc.split(':')[1] !== params[0]).length }] };
  }
  if (/^SELECT COUNT\(\*\)::int AS count/.test(s)) return { rows: [{ count: db.versions.length, latest: null }] };
  return { rows: [] };
}

vi.mock('../../db/pool.js', () => ({
  query: vi.fn(async (sql, params) => answer(sql, params)),
  withTransaction: vi.fn(async (fn) => fn(async (sql, params) => answer(sql, params))),
  pool: { end: vi.fn(async () => {}) },
}));
const esl = vi.hoisted(() => ({ eslCommand: vi.fn(async () => ''), eslStatus: vi.fn(() => ({})) }));
vi.mock('../../services/eslService.js', () => esl);
// decryptSecret wrapped in a spy (real behaviour): the diagnostics must count versions by key id, never decrypt.
vi.mock('../../services/secretBox.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, decryptSecret: vi.fn(real.decryptSecret) };
});
vi.mock('../../services/freeSwitchPathService.js', () => ({
  fsPathService: { getDialplanDir: () => path.join(state.conf, 'dialplan'), getScriptDir: () => '/fs/scripts' },
}));
vi.mock('../../middleware/auth.js', () => ({
  requireAuth: (req, res, next) => { req.user = { id: 1, role: 'SUPER_ADMIN', tenantId: null }; next(); },
}));
vi.mock('../../../platform/drivers/FreeSwitchDriver.js', () => ({ FreeSwitchDriver: class {} }));
vi.mock('../../../platform/configuration/providers/index.js', async () => {
  const { EventSocketProvider } = await import('../../../platform/configuration/providers/EventSocketProvider.js');
  const { ConferenceProvider } = await import('../../../platform/configuration/providers/ConferenceProvider.js');
  const { VarsProvider } = await import('../../../platform/configuration/providers/VarsProvider.js');
  const { GatewayFileProvider } = await import('../../../platform/configuration/providers/GatewayFileProvider.js');
  const drv = {
    resolveConfigPath: (rel) => path.join(state.conf, rel),
    resolveConfigurationPath: (a, b) => path.join(state.conf, a, b),
    resolveSipProfilePath: (rel) => path.join(state.conf, 'sip_profiles', rel),
    reloadXml: async () => state.reloadOutput,
    rescanSofiaGateway: async () => ({ success: true, output: '+OK' }),
    reloadSofiaProfile: async () => ({ success: true, output: '+OK' }),
    getGlobalVar: async () => 'x',
    getSofiaStatus: async () => ({ raw: 'ok' }),
    isConnected: async () => true,
  };
  return {
    registerAll: async (registry) => {
      registry.register(new EventSocketProvider(drv));
      registry.register(new ConferenceProvider(drv));
      registry.register(new VarsProvider(drv));
      registry.register(new GatewayFileProvider(drv, 'external', 'd4trunk'));
      registry.register(new GatewayFileProvider(drv, 'external', 'customer_trunk'));
    },
  };
});

const scratch = mkdtempSync(path.join(tmpdir(), 'd4-cfg-'));
state.conf = path.join(scratch, 'conf');
process.env.PLATFORM_DATA_DIR = path.join(scratch, 'data');
const KEY = path.join(scratch, 'gateway.key');
const KEY_B = path.join(scratch, 'gateway-b.key');
writeFileSync(KEY, randomBytes(32).toString('hex'), { mode: 0o400 });
writeFileSync(KEY_B, randomBytes(32).toString('hex'), { mode: 0o400 });

const { config } = await import('../../config/index.js');
// PR-E: a restore may only write below the configured FreeSWITCH folders; this test's conf folder is that one.
{
  const { fsConfig } = await import('../../config/fsConfig.js');
  const conf = state.conf.replace(/\\/g, '/');
  Object.assign(fsConfig, { confDir: conf, dialplanDir: `${conf}/dialplan`, sipProfileDir: `${conf}/sip_profiles` });
}
const { resetSecretBoxCache, keyedChecksum } = await import('../../services/secretBox.js');
const { default: router } = await import('../../routes/v1/platformConfig.js');
const { errorHandler } = await import('../../middleware/asyncHandler.js');
const { MASK, maskText } = await import('../../../platform/configuration/secrets/secretFields.js');
const { decryptVersionContent, CONFIG_VERSION_LABEL, checksumMatches } = await import('../../../platform/configuration/secrets/versionSecrets.js');
const { DeploymentManager } = await import('../../../platform/configuration/deploy/DeploymentManager.js');
const { reconcileConfigSecrets } = await import('../../../platform/configuration/secrets/configSecretsReconcile.js');
const { decryptSecret } = await import('../../services/secretBox.js');
const { main: secretsMain } = await import('../../../scripts/gateway-secrets.js');

const app = express();
app.use(express.json());
app.use('/api/v1/platform/config', router);
app.use(errorHandler);
const api = (m, p, body) => (m === 'get' ? request(app).get(`/api/v1/platform/config${p}`) : request(app)[m](`/api/v1/platform/config${p}`).send(body ?? {}));

const useKey = (file, old = '') => { config.gatewaySecrets.keyFile = file; config.gatewaySecrets.oldKeyFile = old; resetSecretBoxCache(); };
const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
const ESL = path.join('autoload_configs', 'event_socket.conf.xml');
const eslFile = () => path.join(state.conf, ESL);
const ALL_SECRETS = ['D4dummyEslPw31', 'D4newEslPw4488', 'D4dummyPin8841', 'D4dummyModPin92', 'D4dummyVarsPw77', 'D4dummyTrunkPw64', 'D4custTrunkPw33'];
/** Acceptance 1: nothing stored or returned holds a secret value. */
const assertClean = (...values) => {
  const j = JSON.stringify([db.versions.map(({ xml_content_enc: _enc, ...r }) => r), db.audits, ...values]);   // enc: ciphertext only
  for (const s of ALL_SECRETS) expect(j).not.toContain(s);
};
const quietLogs = () => vi.spyOn(console, 'error').mockImplementation(() => {});

function resetFiles() {
  rmSync(state.conf, { recursive: true, force: true });
  mkdirSync(path.join(state.conf, 'autoload_configs'), { recursive: true });
  mkdirSync(path.join(state.conf, 'sip_profiles', 'external'), { recursive: true });
  writeFileSync(eslFile(), SAMPLES['event-socket'].xml);
  writeFileSync(path.join(state.conf, 'autoload_configs', 'conference.conf.xml'), SAMPLES.conference.xml);
  writeFileSync(path.join(state.conf, 'vars.xml'), SAMPLES.vars.xml);
  writeFileSync(path.join(state.conf, 'sip_profiles', 'external', 'd4trunk.xml'), SAMPLES['gateway:external:d4trunk'].xml);
  writeFileSync(path.join(state.conf, 'sip_profiles', 'external', 'customer_trunk.xml'),
    SAMPLES['gateway:external:d4trunk'].xml.replace(/d4trunk/g, 'customer_trunk').replace('D4dummyTrunkPw64', 'D4custTrunkPw33'));
}

beforeAll(() => { resetFiles(); });
beforeEach(() => {
  db.versions.length = 0; db.audits.length = 0; db.gateways.length = 0; db.sql.length = 0; db.seq.v = 0; db.seq.a = 0;
  state.reloadOutput = { success: true, output: '+OK [Success]' };
  useKey(KEY);
  resetFiles();
});
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); delete process.env.PLATFORM_DATA_DIR; useKey(''); });

describe('P-1 read, preview, deploy: masked outputs, masked + encrypted history', () => {
  it('GET /:providerId masks secret entries (flag sensitive/masked) and returns a keyed fingerprint', async () => {
    const r = await api('get', '/event-socket');
    expect(r.status).toBe(200);
    const pw = r.body.entries.find((e) => e.key === 'password');
    expect(pw).toMatchObject({ value: MASK, sensitive: true, masked: true });
    expect(r.body.entries.find((e) => e.key === 'listen-ip').value).toBe('127.0.0.1');
    const raw = readFileSync(eslFile(), 'utf8');
    expect(r.body.checksum).toBe(keyedChecksum(raw));
    expect(r.body.checksum).not.toBe(sha(raw));
    const conf = await api('get', '/conference');
    expect(conf.body.entries.find((e) => e.key === 'default___pin').value).toBe(MASK);
    expect(conf.body.entries.find((e) => e.key === 'default___pin-retries').value).toBe('3');
    assertClean(r.body, conf.body);
  });

  it('drift (preview and deploy): 409 with code configuration_drift in the body, message unchanged', async () => {
    quietLogs();
    for (const verb of ['preview', 'deploy']) {
      const r = await api('post', `/event-socket/${verb}`, { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.30' }], expectedChecksum: 'f'.repeat(64) });
      expect(r.status).toBe(409);
      expect(r.body).toEqual({ code: 'configuration_drift',
        error: `Configuration changed outside the UI since you loaded this page. Reload the page to fetch the latest version before ${verb === 'preview' ? 'previewing' : 'deploying'}.` });
    }
  });

  it('preview: currentRaw / proposedRaw / diff masked; drift check accepts keyed and plain fingerprints', async () => {
    const raw = readFileSync(eslFile(), 'utf8');
    const changes = [{ op: 'set', key: 'password', value: 'D4newEslPw4488' }];
    for (const expectedChecksum of [keyedChecksum(raw), sha(raw)]) {
      const r = await api('post', '/event-socket/preview', { changes, expectedChecksum });
      expect(r.status).toBe(200);
      expect(r.body.diffSummary).toBe('~ password: •••• (changed)');
      expect(r.body.currentRaw).toBe(maskText(raw, 'event-socket'));
      assertClean(r.body);
    }
    quietLogs();
    expect((await api('post', '/event-socket/preview', { changes, expectedChecksum: 'f'.repeat(64) })).status).toBe(409);
  });

  it('deploy: file exact; xml_content masked, xml_content_enc = exact text bound to the row; keyed checksum; nothing leaks', async () => {
    const before = readFileSync(eslFile(), 'utf8');
    const r = await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.2' }], reason: 'D4 test' });
    expect(r.status).toBe(200);
    const live = readFileSync(eslFile(), 'utf8');
    expect(live).toContain('value="D4dummyEslPw31"');                 // the live password is untouched
    expect(live).toBe(before.replace('127.0.0.1', '127.0.0.2'));
    const [row] = db.versions;
    expect(row.content_format).toBe('masked+enc-v1');
    expect(row.xml_content).toBe(maskText(live, 'event-socket'));
    expect(decryptVersionContent(row).plain).toBe(live);
    expect(() => decryptSecret(row.xml_content_enc, { label: CONFIG_VERSION_LABEL, rowId: row.id + 1, tenantId: null })).toThrow();
    expect(row.checksum).toBe(keyedChecksum(live));
    expect(r.body.checksumAfter).toBe(keyedChecksum(live));
    expect(r.body.checksumBefore).toBe(keyedChecksum(before));
    assertClean(r.body);
  });

  it('changing the ESL password: file has the new one; every output says "•••• (changed)"', async () => {
    const r = await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'password', value: 'D4newEslPw4488' }] });
    expect(r.status).toBe(200);
    expect(readFileSync(eslFile(), 'utf8')).toContain('value="D4newEslPw4488"');
    expect(r.body.diffSummary).toBe('~ password: •••• (changed)');
    expect(db.versions[0].diff_summary).toBe('~ password: •••• (changed)');
    const hist = await api('get', '/event-socket/history');
    const audit = await api('get', '/event-socket/audit');
    const globalAudit = await api('get', '/audit');
    const summary = await api('get', '/summary');
    assertClean(r.body, hist.body, audit.body, globalAudit.body, summary.body);
    const sv = summary.body.providers.find((p) => p.id === 'event-socket').activeVersion;
    expect(Object.keys(sv).sort()).toEqual(['checksum', 'content_format', 'deployed_at', 'id', 'is_active', 'provider_id', 'version_num']);
    expect(hist.body.versions[0]).toMatchObject({ rollback_available: true, content_format: 'masked+enc-v1' });
  });
});

describe('P-2 "unchanged" for a masked field keeps the live secret (acceptance 4)', () => {
  it('a change carrying •••• for the password keeps the live password', async () => {
    const r = await api('post', '/event-socket/deploy', { changes: [
      { op: 'set', key: 'password', value: MASK }, { op: 'set', key: 'listen-port', value: '8022' }] });
    expect(r.status).toBe(200);
    const live = readFileSync(eslFile(), 'utf8');
    expect(live).toContain('value="D4dummyEslPw31"');
    expect(live).not.toContain(MASK);
    expect(live).toContain('value="8022"');
    expect(r.body.diffSummary).toBe('~ listen-port: "8021" → "8022"');
  });

  it('conference: a masked PIN left unchanged stays the live PIN', async () => {
    const r = await api('post', '/conference/deploy', { changes: [
      { op: 'set', key: 'default___pin', value: MASK }, { op: 'set', key: 'default___pin-retries', value: '4' }] });
    expect(r.status).toBe(200);
    const live = readFileSync(path.join(state.conf, 'autoload_configs', 'conference.conf.xml'), 'utf8');
    expect(live).toContain('value="D4dummyPin8841"');
    expect(live).toContain('<param name="pin-retries" value="4"/>');
    assertClean(r.body);
  });

  it('a •••• that has no live value is refused (422) before backup or write; the file is unchanged', async () => {
    quietLogs();
    const before = readFileSync(eslFile(), 'utf8');
    const r = await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: `${MASK}` }] });
    expect(r.status).toBe(422);
    expect(r.body).toEqual({ error: expect.stringMatching(/hidden value/), code: 'MASKED_VALUE_NOT_WRITTEN' });
    expect(readFileSync(eslFile(), 'utf8')).toBe(before);
    expect(db.versions).toEqual([]);
    expect(db.audits.at(-1)).toMatchObject({ action: 'deploy', status: 'failed', backup_path: null });
  });

  // Review round 2 (NOTE): the guard looks at secret positions, not at counts — a live file that already holds a
  // literal •••• as its password is never written back with it (before: the count did not grow, so it passed).
  it('guard: a live file whose password is a literal •••• is refused (422), file unchanged', async () => {
    quietLogs();
    const lit = readFileSync(eslFile(), 'utf8').replace(/(name="password" value=")[^"]*"/, `$1${MASK}"`);
    expect(lit).toContain(`value="${MASK}"`);
    writeFileSync(eslFile(), lit);
    const r = await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.31' }] });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('MASKED_VALUE_NOT_WRITTEN');
    expect(readFileSync(eslFile(), 'utf8')).toBe(lit);
    const p = await api('post', '/event-socket/preview', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.31' }] });
    expect(p.body.validation.valid).toBe(false);
  });
});

describe('P-3 rollback (acceptance 2)', () => {
  it('with the key: restores the exact file incl. the secret; the new row is re-encrypted for its own id', async () => {
    const v1Text = readFileSync(eslFile(), 'utf8');
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.3' }] });
    const v1 = db.versions[0];
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'password', value: 'D4newEslPw4488' }] });
    expect(readFileSync(eslFile(), 'utf8')).toContain('D4newEslPw4488');
    const r = await api('post', `/event-socket/rollback/${v1.id}`, {});
    expect(r.status).toBe(200);
    const live = readFileSync(eslFile(), 'utf8');
    expect(live).toBe(v1Text.replace('127.0.0.1', '127.0.0.3'));
    expect(live).toContain('value="D4dummyEslPw31"');
    const nv = db.versions.at(-1);
    expect(nv.id).toBe(r.body.versionId);
    expect(nv.content_format).toBe('masked+enc-v1');
    expect(decryptVersionContent(nv).plain).toBe(live);
    expect(nv.xml_content_enc).not.toBe(v1.xml_content_enc);
    expect(nv.xml_content).toBe(maskText(live, 'event-socket'));
    const diff = await api('get', `/event-socket/history/${v1.id}/diff/${db.versions[1].id}`);
    expect(diff.body.diff).toBe('~ password: •••• (changed)');
    assertClean(r.body, diff.body);
  });

  it('a version stored without the key is refused before any backup or write', async () => {
    useKey('');
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.4' }] });
    const masked = db.versions[0];
    expect(masked).toMatchObject({ content_format: 'masked', xml_content_enc: null });
    // Review round 1 (SHOULD 3): no key → not the plain SHA-256 (a short PIN could be guessed from it next to the
    // masked text) but a per-process fingerprint, which the drift check of this process accepts.
    const fileNow = readFileSync(eslFile(), 'utf8');
    expect(masked.checksum).not.toBe(sha(fileNow));
    expect(masked.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(checksumMatches(fileNow, masked.checksum)).toBe(true);
    const read = await api('get', '/event-socket');
    expect(read.body.checksum).toBe(masked.checksum);
    expect(read.body.checksum).not.toBe(sha(fileNow));
    expect(masked.xml_content).not.toContain('D4dummyEslPw31');
    useKey(KEY);
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.5' }] });
    const backupsBefore = existsSync(path.join(scratch, 'data', 'config-backups', 'event-socket'))
      ? readdirSync(path.join(scratch, 'data', 'config-backups', 'event-socket')).length : 0;
    const before = readFileSync(eslFile(), 'utf8');
    quietLogs();
    const r = await api('post', `/event-socket/rollback/${masked.id}`, {});
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'Rollback not available for this version (stored without the encryption key).', code: 'ROLLBACK_NOT_AVAILABLE' });
    expect(readFileSync(eslFile(), 'utf8')).toBe(before);
    expect(readdirSync(path.join(scratch, 'data', 'config-backups', 'event-socket')).length).toBe(backupsBefore);
    expect(db.versions.length).toBe(2);
    expect((await api('get', '/event-socket/history')).body.versions.find((v) => v.id === masked.id).rollback_available).toBe(false);
  });

  it('history: rollback_available is false for a masked row and for a copy under a key that is not loaded (no decrypt)', async () => {
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.21' }] });
    useKey('');
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.22' }] });
    useKey(KEY);
    const avail = async () => Object.fromEntries((await api('get', '/event-socket/history')).body.versions.map((h) => [h.id, h.rollback_available]));
    expect(await avail()).toEqual({ 1: true, 2: false });
    useKey(KEY_B);
    expect(await avail()).toEqual({ 1: false, 2: false });
    useKey(KEY_B, KEY);
    expect(await avail()).toEqual({ 1: true, 2: false });
    const h = (await api('get', '/event-socket/history')).body.versions[0];
    expect(h).not.toHaveProperty('enc_key_id');
    expect(h).not.toHaveProperty('has_mask');
  });

  it('diff of an exact and a masked version: compared masked, no false "•••• (changed)"', async () => {
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.23' }] });
    useKey('');
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.24' }] });
    useKey(KEY);
    const d = await api('get', '/event-socket/history/1/diff/2');
    expect(d.status).toBe(200);
    expect(d.body.diff).toMatch(/listen-ip/);
    expect(d.body.diff).not.toMatch(/password/);
    expect(d.body.diff).not.toContain('(changed)');
  });

  it('an exact copy the server key cannot read is refused (other key), nothing written', async () => {
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.6' }] });
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.7' }] });
    useKey(KEY_B);
    quietLogs();
    const before = readFileSync(eslFile(), 'utf8');
    const r = await api('post', `/event-socket/rollback/${db.versions[0].id}`, {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('ROLLBACK_KEY_UNAVAILABLE');
    expect(readFileSync(eslFile(), 'utf8')).toBe(before);
  });
});

describe('P-4 tenant gateway files are view-only in Config Center (acceptance 6)', () => {
  it('deploy and rollback refused 403 for a gateway the Gateways module manages; file unchanged; read says readOnly', async () => {
    quietLogs();
    const file = path.join(state.conf, 'sip_profiles', 'external', 'd4trunk.xml');
    const before = readFileSync(file, 'utf8');
    db.gateways.push('d4trunk');
    const read = await api('get', '/gateway:external:d4trunk');
    expect(read.body).toMatchObject({ readOnly: true });
    expect(read.body.entries.find((e) => e.key === 'password').value).toBe(MASK);
    const r = await api('post', '/gateway:external:d4trunk/deploy', { changes: [{ op: 'set', key: 'ping', value: '30' }] });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('GATEWAY_FILE_MANAGED');
    expect(r.body.error).toMatch(/Gateways screen/);
    expect(readFileSync(file, 'utf8')).toBe(before);
    // rollback: a version of this provider recorded earlier (e.g. before D4) is refused as well
    db.versions.push({ id: 900, tenant_id: null, provider_id: 'gateway:external:d4trunk', version_num: 1, content_format: null,
      xml_content: before.replace('D4dummyTrunkPw64', 'older-plain-value') });
    const rb = await api('post', '/gateway:external:d4trunk/rollback/900', {});
    expect(rb.status).toBe(403);
    expect(readFileSync(file, 'utf8')).toBe(before);
    assertClean(read.body, r.body, rb.body);
  });

  it('a file carrying the Gateways module marker is refused even without a row', async () => {
    quietLogs();
    const own = path.join(state.conf, 'sip_profiles', 'external', 'd4trunk.xml');
    writeFileSync(own, `<!--\n  ENRS SIP Gateway: d4trunk (generic_sip)\n-->\n${SAMPLES['gateway:external:d4trunk'].xml}`);
    expect((await api('post', '/gateway:external:d4trunk/deploy', { changes: [{ op: 'set', key: 'ping', value: '30' }] })).status).toBe(403);
  });

  // Backup folders are named after the provider id ("gateway:…"): ":" is not allowed in Windows folder names
  // (true before D4 too), so this one runs on Linux (the dev distro and the lab) only.
  it.skipIf(process.platform === 'win32')('a customer gateway file (not managed by the Gateways module) still deploys', async () => {
    const cust = await api('post', '/gateway:external:customer_trunk/deploy', { changes: [{ op: 'set', key: 'ping', value: '30' }] });
    expect(cust.body.error ?? null).toBeNull();
    expect(cust.status).toBe(200);
    const live = readFileSync(path.join(state.conf, 'sip_profiles', 'external', 'customer_trunk.xml'), 'utf8');
    expect(live).toContain('value="D4custTrunkPw33"');
    expect(live).toContain('<param name="ping" value="30"/>');
    assertClean(cust.body);
  });

  it('when the gateway list cannot be read, the write is refused (503), nothing changed', async () => {
    quietLogs();
    const dm = new DeploymentManager({ loadGatewayNames: async () => { throw new Error('db down'); } });
    const { GatewayFileProvider } = await import('../../../platform/configuration/providers/GatewayFileProvider.js');
    const p = new GatewayFileProvider({ resolveSipProfilePath: (r) => path.join(state.conf, 'sip_profiles', r) }, 'external', 'customer_trunk');
    const err = await dm.deploy(p, [{ op: 'set', key: 'ping', value: '31' }], {}).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 503, code: 'GATEWAY_OWNERSHIP_UNKNOWN' });
  });

  it('the 503 reaches the browser with its code', async () => {
    quietLogs();
    state.gatewayNamesFail = true;
    try {
      const r = await api('post', '/gateway:external:customer_trunk/deploy', { changes: [{ op: 'set', key: 'ping', value: '31' }] });
      expect(r.status).toBe(503);
      expect(r.body).toEqual({ error: expect.stringMatching(/could not check/), code: 'GATEWAY_OWNERSHIP_UNKNOWN' });
    } finally { state.gatewayNamesFail = false; }
  });
});

describe('P-5 error text and failed steps are masked', () => {
  it('a reload failure that echoes a secret: response, audit error and steps masked; file restored', async () => {
    quietLogs();
    const before = readFileSync(eslFile(), 'utf8');
    state.reloadOutput = { success: false, output: '-ERR near <param name="password" value="D4newEslPw4488"/> and D4dummyEslPw31' };
    const r = await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'password', value: 'D4newEslPw4488' }] });
    expect(r.status).toBe(500);
    expect(readFileSync(eslFile(), 'utf8')).toBe(before);                 // auto-restore from backup
    const audit = db.audits.at(-1);
    expect(audit).toMatchObject({ action: 'deploy', status: 'failed' });
    expect(audit.error).toContain(MASK);
    assertClean(r.body);
  });
});

describe('P-6 file modes (acceptance 5)', () => {
  it.skipIf(process.platform === 'win32')('a rewritten file keeps its mode; backups are 0600 in 0700 folders', async () => {
    const { chmodSync } = await import('fs');
    chmodSync(eslFile(), 0o640);
    const r = await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.8' }] });
    expect(r.status).toBe(200);
    expect(statSync(eslFile()).mode & 0o7777).toBe(0o640);
    chmodSync(eslFile(), 0o644);
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.9' }] });
    expect(statSync(eslFile()).mode & 0o7777).toBe(0o644);                // not tightened either
    const dir = path.join(scratch, 'data', 'config-backups', 'event-socket');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(scratch, 'data', 'config-backups')).mode & 0o777).toBe(0o700);
    for (const f of readdirSync(dir)) expect(statSync(path.join(dir, f)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('a new file is created 0640', async () => {
    const { AtomicWriter } = await import('../../../platform/configuration/deploy/AtomicWriter.js');
    const f = path.join(scratch, 'new', 'x.conf.xml');
    await new AtomicWriter().write(f, '<x/>');
    expect(statSync(f).mode & 0o7777).toBe(0o640);
  });

  // gid 0 (root): a non-root backend outside that group cannot give a file this group.
  const canChownToRoot = process.platform === 'win32' || process.getuid() === 0 || process.getgroups().includes(0);
  it.skipIf(canChownToRoot)('a group that cannot be set: 409 FS_GROUP_NOT_APPLIED with its code in the body, no file', async () => {
    const { AtomicWriter } = await import('../../../platform/configuration/deploy/AtomicWriter.js');
    const w = new AtomicWriter();
    w.setFileGroup(0);
    const f = path.join(scratch, 'new', 'grp.conf.xml');
    const err = await w.write(f, '<x/>').catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: 'FS_GROUP_NOT_APPLIED',
      httpBody: { error: expect.stringMatching(/FreeSWITCH group/), code: 'FS_GROUP_NOT_APPLIED' } });
    expect(existsSync(f)).toBe(false);
    expect(readdirSync(path.dirname(f)).filter((n) => n.startsWith('grp.conf.xml'))).toEqual([]);
  });

  // Review round 1 (FreeSWITCH, MUST 2): owner kept; setuid / setgid / sticky bits never copied.
  it.skipIf(process.platform === 'win32')('setuid / setgid bits of the old file are not copied; owner and group stay', async () => {
    const { chmodSync } = await import('fs');
    const { AtomicWriter } = await import('../../../platform/configuration/deploy/AtomicWriter.js');
    const f = path.join(scratch, 'new', 'suid.conf.xml');
    writeFileSync(f, '<old/>');
    chmodSync(f, 0o6750);
    const before = statSync(f);
    await new AtomicWriter().write(f, '<new/>');
    const after = statSync(f);
    expect(after.mode & 0o7777).toBe(0o750);
    expect([after.uid, after.gid]).toEqual([before.uid, before.gid]);
    expect(readFileSync(f, 'utf8')).toBe('<new/>');
  });

  // A file owned by another user (here: reported as owned by uid+1) cannot keep that owner without root.
  const isRoot = process.platform === 'win32' || process.getuid() === 0;
  const otherOwner = async (f, mode) => {
    const fsMod = await import('fs');
    const real = fsMod.promises.stat.bind(fsMod.promises);
    const spy = vi.spyOn(fsMod.promises, 'stat').mockImplementation(async (p, ...rest) => {
      const st = await real(p, ...rest);
      if (path.resolve(String(p)) !== path.resolve(f)) return st;
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: st.uid + 1, mode: (st.mode & ~0o7777) | mode });
    });
    return spy;
  };
  it.skipIf(isRoot)('another owner, group cannot read (0600): 409 FS_OWNER_NOT_KEPT with its code, file unchanged, no temp left', async () => {
    const { AtomicWriter } = await import('../../../platform/configuration/deploy/AtomicWriter.js');
    const f = path.join(scratch, 'new', 'owner600.conf.xml');
    writeFileSync(f, '<old/>');
    const spy = await otherOwner(f, 0o600);
    try {
      const err = await new AtomicWriter().write(f, '<new/>').catch((e) => e);
      expect(err).toMatchObject({ status: 409, code: 'FS_OWNER_NOT_KEPT',
        httpBody: { error: expect.stringMatching(/belongs to another user/), code: 'FS_OWNER_NOT_KEPT' } });
    } finally { spy.mockRestore(); }
    expect(readFileSync(f, 'utf8')).toBe('<old/>');
    expect(readdirSync(path.dirname(f)).filter((n) => n.startsWith('owner600.conf.xml.tmp'))).toEqual([]);
  });
  it.skipIf(isRoot)('another owner, group can read (0640): written; FreeSWITCH keeps reading it through the group', async () => {
    const { AtomicWriter } = await import('../../../platform/configuration/deploy/AtomicWriter.js');
    const f = path.join(scratch, 'new', 'owner640.conf.xml');
    writeFileSync(f, '<old/>');
    const spy = await otherOwner(f, 0o640);
    try { await new AtomicWriter().write(f, '<new/>'); } finally { spy.mockRestore(); }
    expect(readFileSync(f, 'utf8')).toBe('<new/>');
    expect(statSync(f).mode & 0o777).toBe(0o640);
  });
});

describe('P-7 reconcile of history written before D4 (start-up / npm run config:secrets)', () => {
  const legacy = () => {
    const xml = SAMPLES['event-socket'].xml;
    db.versions.push({ id: 50, tenant_id: null, provider_id: 'event-socket', file_path: 'x', version_num: 1, xml_content: xml,
      checksum: sha(xml), is_active: true, reason: 'old', diff_summary: '~ password: "D4newEslPw4488" → "D4dummyEslPw31"',
      deploy_meta: { checksumBefore: sha('older file'), checksumAfter: sha(xml), steps: [{ name: 'Reload XML', output: 'password=D4dummyEslPw31' }] },
      content_format: null, xml_content_enc: null });
    db.audits.push({ id: 70, provider_id: 'event-socket', action: 'deploy', status: 'success', error: null, version_id: 50,
      old_value: { checksumBefore: sha('older file') }, new_value: { changedKeys: ['password'], checksumAfter: sha(xml) },
      deploy_meta: { diffSummary: '~ password: "D4newEslPw4488" → "D4dummyEslPw31"', checksumBefore: sha('older file'), checksumAfter: sha(xml) } });
    db.audits.push({ id: 71, provider_id: 'event-socket', action: 'read', status: 'success', error: null, deploy_meta: null });
    return xml;
  };

  it('with the key: exact text kept encrypted, everything else masked, keyed fingerprint; twice = no change', async () => {
    const xml = legacy();
    const r1 = await reconcileConfigSecrets();
    expect(r1.counts).toMatchObject({ checked: 1, encrypted: 1, masked: 0, failed: 0, audit: 1 });
    const row = db.versions[0];
    expect(row.content_format).toBe('masked+enc-v1');
    expect(decryptVersionContent(row).plain).toBe(xml);
    expect(row.checksum).toBe(keyedChecksum(xml));
    expect(row.diff_summary).toBe('~ password: •••• (changed)');
    // Review round 1 (SHOULD 4): pre-D4 fingerprints keyed where they are the version's text, else cleared.
    expect(row.deploy_meta).toMatchObject({ checksumBefore: null, checksumAfter: keyedChecksum(xml) });
    const audit = db.audits.find((a) => a.id === 70);
    expect(audit.old_value).toEqual({ checksumBefore: null });
    expect(audit.new_value).toEqual({ changedKeys: ['password'], checksumAfter: keyedChecksum(xml) });
    expect(audit.deploy_meta).toMatchObject({ checksumBefore: null, checksumAfter: keyedChecksum(xml), checksums: 'reconciled' });
    assertClean();
    const snapshot = JSON.stringify([db.versions, db.audits]);
    const r2 = await reconcileConfigSecrets();
    expect(r2.counts).toMatchObject({ checked: 0, encrypted: 0, masked: 0, audit: 0, failed: 0 });
    expect(JSON.stringify([db.versions, db.audits])).toBe(snapshot);
    // and the reconciled row rolls back exactly
    const rb = await api('post', '/event-socket/rollback/50', {});
    expect(rb.status).toBe(200);
    expect(readFileSync(eslFile(), 'utf8')).toBe(xml);
  });

  it('without the key: masked, format "masked" (no exact copy any more); twice = no change', async () => {
    legacy();
    useKey('');
    const r1 = await reconcileConfigSecrets();
    expect(r1).toMatchObject({ keyAvailable: false, counts: expect.objectContaining({ masked: 1, encrypted: 0 }) });
    expect(db.versions[0]).toMatchObject({ content_format: 'masked', xml_content_enc: null });
    // no key: no plain SHA-256 left next to the masked text (row checksum per-process, the others cleared)
    expect(db.versions[0].checksum).not.toBe(sha(SAMPLES['event-socket'].xml));
    expect(db.versions[0].deploy_meta).toMatchObject({ checksumBefore: null, checksumAfter: null });
    const audit = db.audits.find((a) => a.id === 70);
    expect([audit.old_value.checksumBefore, audit.new_value.checksumAfter, audit.deploy_meta.checksumAfter]).toEqual([null, null, null]);
    assertClean();
    const snapshot = JSON.stringify([db.versions, db.audits]);
    expect((await reconcileConfigSecrets()).counts).toMatchObject({ masked: 0, audit: 0 });
    expect(JSON.stringify([db.versions, db.audits])).toBe(snapshot);
  });

  it('rekey (npm run gateway:rekey): exact copies move to the new key; counts only printed', async () => {
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.10' }] });
    const exact = decryptVersionContent(db.versions[0]).plain;
    useKey(KEY_B, KEY);
    const lines = [];
    const code = await secretsMain('rekey', { say: (l) => lines.push(l) });
    expect(code).toBe(0);
    const out = lines.join('\n');
    expect(out).toMatch(/\[config-secrets\] rekey: checked 1, encrypted 0, masked without key 0, rekeyed 1/);
    expect(out).toMatch(/versions under another key left: 0/);
    useKey(KEY_B);
    expect(decryptVersionContent(db.versions[0]).plain).toBe(exact);
    expect(db.versions[0].checksum).toBe(keyedChecksum(exact));
    for (const s of ALL_SECRETS) expect(out).not.toContain(s);
    const again = [];
    await secretsMain('config', { say: (l) => again.push(l) });
    expect(again.join('\n')).toMatch(/reconcile: checked 0/);
  });
});

describe('P-9 diagnostics: Config Center versions the current key cannot read (QA gap, review round 2)', () => {
  it('a row under another key id is counted; nothing is decrypted', async () => {
    const { checkGatewayKey } = await import('../../services/diagnosticsService.js');
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.40' }] });   // key A
    useKey(KEY_B);
    await api('post', '/event-socket/deploy', { changes: [{ op: 'set', key: 'listen-ip', value: '127.0.0.41' }] });   // key B
    expect(new Set(db.versions.map((r) => r.xml_content_enc.split(':')[1])).size).toBe(2);
    decryptSecret.mockClear();
    const c = await checkGatewayKey();
    expect(c.gateway_key.config_versions_unreadable_with_current_key).toBe(1);
    expect(c.status).toBe('warn');
    expect(c.detail).toMatch(/1 Config Center version\(s\) cannot be rolled back/);
    expect(decryptSecret).not.toHaveBeenCalled();
    useKey(KEY);
    expect((await checkGatewayKey()).gateway_key.config_versions_unreadable_with_current_key).toBe(1);
    expect(decryptSecret).not.toHaveBeenCalled();
  });
});

describe('P-8 static scan: the new D4 files never log or print a row, a text or an error object', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const files = ['secretFields.js', 'versionSecrets.js', 'configSecretsReconcile.js', 'tenantGatewayNames.js']
    .map((f) => path.join(here, '../../../platform/configuration/secrets', f));
  it.each(files)('%s', (f) => {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\b(?:log|logger|console)\.(?:debug|info|warn|error|log)\s*\(([^;]*)\);/g)) {
      expect(m[1]).not.toMatch(/\b(err|row|rows|params|text|exact|plain|xml)\b(?!\s*(?:\?\.|\.)\s*code\b)(?![^']*')/);
    }
  });
});
