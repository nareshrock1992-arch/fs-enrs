/**
 * 0c — IVR deploy on the managed-file writer, end to end against the test database with FreeSWITCH (ESL)
 * mocked: strict reloadxml (C4/C6), "written, not loaded" (C-D4), the connection-key check (C-D2), legacy
 * takeover and refusals (C-D3), the cross-process lock (C8), fs_managed_files (C-D5) and the audit rows.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = 'test-internal-key-32charmin';
const KEY = process.env.INTERNAL_API_KEY;

const scratch = mkdtempSync(path.join(tmpdir(), 'ivr-safe-deploy-')).replace(/\\/g, '/');
process.env.FS_CONF_DIR      = `${scratch}/conf`;
process.env.FS_DIALPLAN_DIR  = `${scratch}/dialplan`;
process.env.FS_SCRIPT_DIR    = `${scratch}/scripts`;
process.env.FS_SOUND_DIR     = `${scratch}/sounds`;
process.env.FS_RECORDING_DIR = `${scratch}/recordings`;

const esl = { down: false, reload: '+OK [Success]', key: 'yes', log: [], loaded: true, onReload: null };
vi.mock('../../services/eslService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  connect: vi.fn(),
  eslCommand: vi.fn(async (cmd) => {
    esl.log.push(cmd.startsWith('lua ~') ? 'key-check' : cmd);
    if (esl.down) throw new Error('ESL not connected');
    if (cmd === 'reloadxml') { if (esl.onReload) { const f = esl.onReload; esl.onReload = null; f(); } return esl.reload; }
    if (cmd.startsWith('lua ~')) return esl.key;
    return '';
  }),
  verifyExtensionLoaded: vi.fn(async () => ({ loaded: esl.loaded, raw: '', attempts: 1 })),
  getConferenceMemberCount: vi.fn(async () => 0),
}));

const { deployFlow, redeployAll } = await import('../../services/deploymentEngine.js');
const { ivrLockLimits, isLegacyIvrDialplan, ENV_KEY_LINE } = await import('../../services/ivrFiles.js');
const { generateIvrExecutorLua } = await import('../../utils/luaGenerator.js');
const { generateDialplanXml } = await import('../../utils/xmlGenerator.js');
const { query, pool } = await import('../../db/pool.js');
const { fsPathService } = await import('../../services/freeSwitchPathService.js');
const { default: server } = await import('../../../server.js');

const luaPath = `${scratch}/scripts/ivr_executor.lua`;
const xmlPath = `${scratch}/dialplan/enrs_ivr.xml`;
let tenantId, orgId, ersId, flowId, flowUuid, numberId;
const NUMBER = `63${String(Date.now()).slice(-4)}`;

const read = (p) => readFileSync(p, 'utf8');
const deploy = () => deployFlow(flowUuid, { deployedBy: null, tenantId });
async function rows() {
  const { rows: r } = await query(`SELECT kind, state, checksum, backup_path, message, deployed_at FROM fs_managed_files WHERE file_path LIKE $1 ORDER BY kind`, [`${scratch}/%`]);
  return Object.fromEntries(r.map(x => [x.kind, x]));
}
async function lastAudit() {
  const { rows: [a] } = await query(`SELECT action, entity_type, entity_id, details FROM audit_logs WHERE entity_type = 'ivr_files' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [flowUuid]);
  return a;
}
async function lastHistory() {
  const { rows: [h] } = await query(`SELECT status, error_message, report FROM ivr_flow_deployments WHERE flow_uuid = $1 ORDER BY id DESC LIMIT 1`, [flowUuid]);
  return h;
}
function noKeyAnywhere(...things) {
  for (const t of things) expect(typeof t === 'string' ? t : JSON.stringify(t)).not.toContain(KEY);
}
function legacyLua() {
  return generateIvrExecutorLua({ apiBase: 'http://127.0.0.1:4100' }).replace(ENV_KEY_LINE, 'local API_KEY      = "fake-legacy-key"');
}

beforeAll(async () => {
  ({ rows: [{ id: tenantId }] } = await query(`INSERT INTO tenants (name, code) VALUES ('IVR0cTenant', $1) RETURNING id`, [`ivr0c-${Date.now()}`]));
  ({ rows: [{ id: orgId }] } = await query(`INSERT INTO organizations (name, tenant_id) VALUES ('IVR0cOrg', $1) RETURNING id`, [tenantId]));
  ({ rows: [{ id: ersId }] } = await query(
    `INSERT INTO ers_configurations (organization_id, tenant_id, name, is_active) VALUES ($1, $2, 'IVR0c ERS', true) RETURNING id`, [orgId, tenantId]));
  const graph = { entry_node_id: 'start', nodes: { start: { type: 'ers_ring_all', ers_configuration_id: ersId, tier: 'primary' } } };
  const { rows: [f] } = await query(
    `INSERT INTO ivr_flows (tenant_id, organization_id, name, graph, is_active) VALUES ($1, $2, 'IVR0c Flow', $3, true) RETURNING id, flow_uuid`,
    [tenantId, orgId, JSON.stringify(graph)]);
  flowId = f.id; flowUuid = f.flow_uuid;
  await query(`INSERT INTO ivr_flow_versions (ivr_flow_id, version_number, graph, published_at) VALUES ($1, 1, $2, now())`, [flowId, JSON.stringify(graph)]);
  ({ rows: [{ id: numberId }] } = await query(
    `INSERT INTO emergency_numbers (number, type, organization_id, tenant_id, ivr_flow_id, is_active) VALUES ($1, 'IVR', $2, $3, $4, true) RETURNING id`,
    [NUMBER, orgId, tenantId, flowId]));
});

let httpUserId = null;
afterAll(async () => {
  if (httpUserId) {
    await query(`DELETE FROM audit_logs WHERE user_id = $1`, [httpUserId]).catch(() => {});
    await query(`DELETE FROM ivr_flow_deployments WHERE deployed_by = $1`, [httpUserId]).catch(() => {});
    await query(`UPDATE fs_managed_files SET deployed_by = NULL WHERE deployed_by = $1`, [httpUserId]).catch(() => {});
    await query(`DELETE FROM users WHERE id = $1`, [httpUserId]).catch(() => {});
  }
  await query(`DELETE FROM fs_managed_files WHERE file_path LIKE $1`, [`${scratch}/%`]).catch(() => {});
  await query(`DELETE FROM audit_logs WHERE entity_type = 'ivr_files' AND entity_id = $1`, [flowUuid]).catch(() => {});
  await query(`DELETE FROM ivr_flow_deployments WHERE flow_uuid = $1`, [flowUuid]).catch(() => {});
  await query(`DELETE FROM emergency_numbers WHERE id = $1`, [numberId]).catch(() => {});
  await query(`DELETE FROM ivr_flow_versions WHERE ivr_flow_id = $1`, [flowId]).catch(() => {});
  await query(`DELETE FROM ivr_flows WHERE id = $1`, [flowId]).catch(() => {});
  await query(`DELETE FROM ers_configurations WHERE id = $1`, [ersId]).catch(() => {});
  await query(`DELETE FROM organizations WHERE id = $1`, [orgId]).catch(() => {});
  await query(`DELETE FROM tenants WHERE id = $1`, [tenantId]).catch(() => {});
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  Object.assign(esl, { down: false, reload: '+OK [Success]', key: 'yes', log: [], loaded: true, onReload: null });
  vi.restoreAllMocks();
  ivrLockLimits.waitMs = 45000;
});

describe('legacy takeover on the first deploy after the upgrade (C-D3)', () => {
  it('unmarked FS-ENRS files are backed up (.legacy.bak) and rewritten with a marker; the key is no longer in the file', async () => {
    mkdirSync(`${scratch}/scripts`, { recursive: true }); mkdirSync(`${scratch}/dialplan`, { recursive: true });
    const oldXml = generateDialplanXml([{ number: NUMBER, flow_uuid: flowUuid, flow_name: 'IVR0c Flow', version_number: 1 }], { nested: false });
    expect(isLegacyIvrDialplan(oldXml)).toBe(true);
    writeFileSync(xmlPath, oldXml, { mode: 0o644 });
    writeFileSync(luaPath, legacyLua(), { mode: 0o640 });

    const report = await deploy();
    expect(report.status).toBe('success');
    expect(report.warnings.join(' ')).toMatch(/took over the existing IVR script/);
    expect(report.warnings.join(' ')).toMatch(/took over the existing IVR dialplan file/);
    const legacyBackups = (d) => readdirSync(d).filter(n => n.endsWith('.legacy.bak'));
    expect(legacyBackups(`${scratch}/scripts`)).toHaveLength(1);
    expect(legacyBackups(`${scratch}/dialplan`)).toHaveLength(1);
    // fix round 1: the executor's legacy backup is a private copy without the old key
    const luaBak = `${scratch}/scripts/${legacyBackups(`${scratch}/scripts`)[0]}`;
    expect(read(luaBak)).not.toContain('fake-legacy-key');
    if (process.platform !== 'win32') expect(statSync(luaBak).mode & 0o777).toBe(0o600);
    expect(read(`${scratch}/dialplan/${legacyBackups(`${scratch}/dialplan`)[0]}`)).toBe(oldXml);
    expect(read(luaPath)).toMatch(/^-- MANAGED BY FS-ENRS\./);
    expect(read(luaPath)).toContain(ENV_KEY_LINE);
    expect(read(luaPath)).not.toContain('fake-legacy-key');
    expect(read(xmlPath)).toMatch(/^<\?xml[^\n]*\n<!-- MANAGED BY FS-ENRS\./);
    if (process.platform !== 'win32') expect(statSync(luaPath).mode & 0o777).toBe(0o640);

    const r = await rows();
    expect(r['ivr-executor']).toMatchObject({ state: 'deployed' });
    expect(r['ivr-dialplan']).toMatchObject({ state: 'deployed' });
    expect(r['ivr-executor'].checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(r['ivr-executor'].deployed_at).not.toBeNull();
    const a = await lastAudit();
    expect(a).toMatchObject({ action: 'ivr.deploy.success', entity_id: flowUuid });
    expect(a.details.files.map(f => f.legacy_taken_over)).toEqual([true, true]);
    noKeyAnywhere(read(luaPath), read(xmlPath), report, a, r);
  });
});

describe('strict reloadxml (C4): broken XML is a failure and the previous files are put back', () => {
  it('"+OK [error near line …]" → failed, both files back byte for byte, a second reload after the restore', async () => {
    expect((await deploy()).status).toBe('success');
    const beforeLua = read(luaPath); const beforeXml = read(xmlPath);
    esl.reload = '+OK [error near line 12]: unclosed tag\n';
    esl.log = [];
    const report = await deploy();
    expect(report.status).toBe('failed');
    expect(report.outcome).toBe('failed_restored');
    expect(report.code).toBe('RELOAD_FAILED');
    expect(report.errors.join(' ')).toMatch(/FreeSWITCH refused the new IVR dialplan.*put the previous IVR files back/);
    expect(read(luaPath)).toBe(beforeLua);
    expect(read(xmlPath)).toBe(beforeXml);
    expect(esl.log.filter(c => c === 'reloadxml')).toHaveLength(2);
    expect(report.steps.map(s => s.name)).toContain('restore_previous_files');
    expect(report.steps.map(s => s.name)).not.toContain('verify_extension_loaded');
    expect((await lastHistory()).status).toBe('failed');
    expect((await rows())['ivr-dialplan'].state).toBe('restored');
    expect((await lastAudit()).action).toBe('ivr.deploy.failed_restored');
    // both reloads refused: FreeSWITCH keeps running its previous configuration (said in plain words)
    expect(report.warnings.join(' ')).toMatch(/keeps running its previous configuration/);
  });

  it('a file that cannot be put back is named, and "calls are not affected" is not claimed (round 2, L4)', async () => {
    expect((await deploy()).status).toBe('success');
    const beforeLua = read(luaPath);
    esl.reload = '+OK [error near line 5]';
    // someone replaces enrs_ivr.xml (new inode) while FreeSWITCH reloads: FS-ENRS must not overwrite it
    esl.onReload = () => { rmSync(xmlPath); writeFileSync(xmlPath, '<!-- replaced on the server -->\n'); };
    const report = await deploy();
    expect(report.outcome).toBe('failed');
    expect(report.errors.join(' ')).toMatch(/could not put the previous enrs_ivr\.xml back\. Ask the server operator to check enrs_ivr\.xml/);
    expect(report.warnings.join(' ')).toMatch(/keeps running its previous configuration until its next reload/);
    expect(report.warnings.join(' ')).not.toMatch(/calls are not affected/);
    expect(read(xmlPath)).toBe('<!-- replaced on the server -->\n');
    expect(read(luaPath)).toBe(beforeLua);                                   // the executor was put back
    rmSync(xmlPath);                                                         // next tests start from a clean dialplan
    esl.reload = '+OK [Success]';
    expect((await deploy()).status).toBe('success');
  });

  it('"-ERR" from reloadxml is a failure too', async () => {
    esl.reload = '-ERR no reply';
    expect((await deploy()).outcome).toBe('failed_restored');
  });
});

describe('ESL down during the deploy (C-D4): "written, not loaded"', () => {
  it('the env-reading executor is already there → files written, status written_not_loaded, history "partial"', async () => {
    expect((await deploy()).status).toBe('success');
    esl.down = true;
    const report = await deploy();
    expect(report.status).toBe('written_not_loaded');
    expect(report.outcome).toBe('written_not_loaded');
    expect(report.warnings.join(' ')).toMatch(/Files written, not loaded/);
    // said once: the executor is live now, the dialplan loads at the next FreeSWITCH reload
    expect(report.warnings.filter(w => /not loaded|not connected|skipped/i.test(w))).toHaveLength(1);
    expect(report.warnings.join(' ')).toMatch(/IVR script is live now; the new dialplan loads at the next FreeSWITCH reload/);
    // round 2: the raw ESL text is not shown to the admin; it is kept in the audit details (and the log)
    expect(report.warnings.join(' ')).not.toContain('ESL not connected');
    expect(report.steps.map(s => s.name)).not.toContain('verify_extension_loaded');
    expect((await lastHistory()).status).toBe('partial');
    const { rows: [f] } = await query(`SELECT last_deployment_status FROM ivr_flows WHERE id = $1`, [flowId]);
    expect(f.last_deployment_status).toBe('partial');
    const r = await rows();
    expect(r['ivr-dialplan'].state).toBe('written_not_loaded');
    expect(r['ivr-executor'].state).toBe('written_not_loaded');
    const audit = await lastAudit();
    expect(audit.action).toBe('ivr.deploy.written_not_loaded');
    expect(audit.details.reload_message).toBe('ESL not connected');
  });

  it('the old executor (key in the file) is there → refused: FreeSWITCH could not confirm the key; files untouched', async () => {
    writeFileSync(luaPath, legacyLua());
    const beforeXml = read(xmlPath);
    esl.down = true;
    const report = await deploy();
    expect(report.status).toBe('failed');
    expect(report.outcome).toBe('refused');
    expect(report.code).toBe('INTERNAL_KEY_NOT_CONFIRMED');
    expect(read(luaPath)).toBe(legacyLua());
    expect(read(xmlPath)).toBe(beforeXml);
    expect((await rows())['ivr-executor'].state).toBe('refused');
  });
});

describe('connection-key check (C-D2)', () => {
  it('FreeSWITCH has no FS_INTERNAL_KEY → refused in plain words, files untouched, audited', async () => {
    esl.key = 'yes';
    expect((await deploy()).status).toBe('success');
    const beforeLua = read(luaPath); const beforeXml = read(xmlPath);
    esl.key = 'no';
    esl.log = [];
    const report = await deploy();
    expect(report.status).toBe('failed');
    expect(report.outcome).toBe('refused');
    expect(report.code).toBe('INTERNAL_KEY_MISSING_IN_FREESWITCH');
    expect(report.errors[0]).toMatch(/Nothing was changed/);
    expect(read(luaPath)).toBe(beforeLua);
    expect(read(xmlPath)).toBe(beforeXml);
    expect(esl.log).not.toContain('reloadxml');
    const a = await lastAudit();
    expect(a).toMatchObject({ action: 'ivr.deploy.refused' });
    expect(a.details.internal_key).toBe('missing');
    noKeyAnywhere(report, a, await rows(), await lastHistory());
  });
});

describe('refusals before anything is written (C-D3)', () => {
  it('a foreign enrs_ivr.xml refuses the deploy; the executor is not touched either', async () => {
    expect((await deploy()).status).toBe('success');
    const beforeLua = read(luaPath);
    writeFileSync(xmlPath, '<include><context name="default"><extension name="customer_ivr"/></context></include>');
    const report = await deploy();
    expect(report.outcome).toBe('refused');
    expect(report.code).toBe('IVR_FILE_NOT_OURS');
    expect(read(luaPath)).toBe(beforeLua);
    expect(read(xmlPath)).toContain('customer_ivr');
    rmSync(xmlPath);
  });

  it('a hand-edited marked file (drift) refuses the deploy and stays as it is', async () => {
    expect((await deploy()).status).toBe('success');
    const edited = read(xmlPath).replace('</include>', '<!-- hand -->\n</include>');
    writeFileSync(xmlPath, edited);
    const report = await deploy();
    expect(report.code).toBe('IVR_FILE_CHANGED_BY_HAND');
    expect(read(xmlPath)).toBe(edited);
    rmSync(xmlPath);
  });
});

describe('one IVR deploy at a time across backend processes (C8)', () => {
  async function holdLock() {
    const client = await pool.connect();
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('fs-enrs:ivr-deploy'))`);
    return async () => { await client.query('COMMIT'); client.release(); };
  }

  it('a deploy waits while another process holds the lock, then runs (files and reload only after the release)', async () => {
    expect((await deploy()).status).toBe('success');
    const before = read(xmlPath);
    const release = await holdLock();
    esl.log = [];
    const pending = deploy();
    await new Promise(r => setTimeout(r, 600));
    expect(read(xmlPath)).toBe(before);                         // nothing written while the other holds it
    expect(esl.log).toEqual([]);                                // not even the key check
    await release();
    const report = await pending;
    expect(report.status).toBe('success');
    expect(read(xmlPath)).not.toBe(before);                     // rewritten (new marker time) after the release
  });

  it('too long a wait → refused IVR_DEPLOY_BUSY, nothing changed, audited', async () => {
    const before = read(xmlPath);
    ivrLockLimits.waitMs = 200;
    const release = await holdLock();
    try {
      const report = await deploy();
      expect(report.outcome).toBe('refused');
      expect(report.code).toBe('IVR_DEPLOY_BUSY');
      expect(read(xmlPath)).toBe(before);
      expect((await lastAudit()).action).toBe('ivr.deploy.refused');
    } finally {
      await release();
    }
  });

  it('two deploys in this process run one after the other', async () => {
    const [a, b] = await Promise.all([deploy(), deploy()]);
    expect(a.status).toBe('success');
    expect(b.status).toBe('success');
    const steps = (r) => r.steps.filter(s => s.name === 'reloadxml')[0];
    const [first, second] = [steps(a), steps(b)].sort((x, y) => x.started_at.localeCompare(y.started_at));
    expect(first.finished_at <= second.started_at).toBe(true);
  });
});

describe('a failed path lookup (round 2, N1)', () => {
  it('is recorded like any other failure: failed, audited, nothing written', async () => {
    expect((await deploy()).status).toBe('success');
    const beforeLua = read(luaPath); const beforeXml = read(xmlPath);
    vi.spyOn(fsPathService, 'getIvrDialplanFile').mockRejectedValueOnce(new Error('dialplan folder lookup failed'));
    const report = await deploy();
    expect(report.status).toBe('failed');
    expect(report.errors.join(' ')).toMatch(/dialplan folder lookup failed/);
    const a = await lastAudit();
    expect(a.action).toBe('ivr.deploy.failed');
    expect(a.details.message).toMatch(/dialplan folder lookup failed/);
    expect(read(luaPath)).toBe(beforeLua);
    expect(read(xmlPath)).toBe(beforeXml);
  });
});

describe('recording the result after the files are live (fix round 1, F1)', () => {
  const trig = async (table, when = '') => {
    await query(`CREATE OR REPLACE FUNCTION ivr0c_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test: record refused'; END $$`);
    await query(`CREATE TRIGGER ivr0c_test_fail BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW ${when} EXECUTE FUNCTION ivr0c_test_fail()`);
  };
  const untrig = async (table) => {
    await query(`DROP TRIGGER IF EXISTS ivr0c_test_fail ON ${table}`);
    await query(`DROP FUNCTION IF EXISTS ivr0c_test_fail()`);
  };

  it('the fs_managed_files insert fails → the deploy still reports success (files written and loaded), with a warning', async () => {
    expect((await deploy()).status).toBe('success');
    const before = await rows();
    await trig('fs_managed_files');
    try {
      const report = await deploy();
      expect(report.status).toBe('success');
      expect(report.outcome).toBe('success');
      expect(report.warnings.join(' ')).toMatch(/could not save the file state of this deploy/);
      expect(report.steps.map(s => s.name)).toContain('verify_extension_loaded');
      expect((await lastAudit()).action).toBe('ivr.deploy.success');             // the audit still went in
    } finally { await untrig('fs_managed_files'); }
    expect((await rows())['ivr-dialplan'].deployed_at).toEqual(before['ivr-dialplan'].deployed_at);  // rolled back to the savepoint
  });

  it('the audit insert fails → still success, the file state is kept, a warning says so', async () => {
    await trig('audit_logs', "WHEN (NEW.entity_type = 'ivr_files')");
    let report;
    try { report = await deploy(); } finally { await untrig('audit_logs'); }
    expect(report.status).toBe('success');
    expect(report.warnings.join(' ')).toMatch(/could not save the audit entry of this deploy/);
    expect((await rows())['ivr-dialplan'].state).toBe('deployed');
  });

  it('extension check fails after a good reload → deploy failed, own audit row ivr.deploy.verify_failed, files stay "deployed"', async () => {
    esl.loaded = false;
    const report = await deploy();
    expect(report.status).toBe('failed');
    expect(report.errors.join(' ')).toMatch(/Ask a platform administrator to open Deployment → Diagnostics\./);
    expect(report.errors.join(' ')).not.toMatch(/GET \/deployment/);
    const a = await lastAudit();
    expect(a).toMatchObject({ action: 'ivr.deploy.verify_failed', entity_id: flowUuid });
    expect(a.details.not_loaded).toEqual([`enrs_ivr_${NUMBER}`]);
    expect((await rows())['ivr-dialplan'].state).toBe('deployed');
    expect((await lastHistory()).status).toBe('failed');
  });
});

describe('HTTP status codes (fix round 1): 200 success, 202 written-not-loaded, 422 failed', () => {
  let token;
  beforeAll(async () => {
    const email = `ivr0c-http-${Date.now()}@test.local`;
    const { rows: [u] } = await query(
      `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
       VALUES ($1, $2, 'SUPER_ADMIN', NULL, true, 'IVR 0c HTTP test') RETURNING id`,
      [email, await bcrypt.hash('Test1234!', 4)]);
    httpUserId = u.id;
    const res = await request(server).post('/api/v1/auth/login').send({ email, password: 'Test1234!' });
    expect(res.status).toBe(200);
    token = res.body.token;
  });
  const post = (url) => request(server).post(url).set('Authorization', `Bearer ${token}`).send({});

  it('POST /deployment/flows/:uuid/deploy → 200 / 202 / 422', async () => {
    const ok = await post(`/api/v1/deployment/flows/${flowUuid}/deploy`);
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('success');
    esl.down = true;
    const notLoaded = await post(`/api/v1/deployment/flows/${flowUuid}/deploy`);
    expect(notLoaded.status).toBe(202);
    expect(notLoaded.body.status).toBe('written_not_loaded');
    esl.down = false; esl.reload = '+OK [error near line 2]';
    const bad = await post(`/api/v1/deployment/flows/${flowUuid}/deploy`);
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ status: 'failed', outcome: 'failed_restored' });
    noKeyAnywhere(ok.body, notLoaded.body, bad.body);
  });

  it('POST /deployment/redeploy-all → 200 / 202 / 422', async () => {
    expect((await post('/api/v1/deployment/redeploy-all')).status).toBe(200);
    esl.down = true;
    const notLoaded = await post('/api/v1/deployment/redeploy-all');
    expect(notLoaded.status).toBe(202);
    expect(notLoaded.body.status).toBe('written_not_loaded');
    esl.down = false; esl.reload = '-ERR no reply';
    const bad = await post('/api/v1/deployment/redeploy-all');
    expect(bad.status).toBe(422);
    expect(bad.body.status).toBe('failed');
  });
});

describe('redeployAll (C6)', () => {
  it('success; broken reload → failed with the previous dialplan back; ESL down → written_not_loaded', async () => {
    const ok = await redeployAll();
    expect(ok).toMatchObject({ status: 'success', esl_reloaded: true });
    const before = read(xmlPath);
    esl.reload = '+OK [error near line 3]';
    const bad = await redeployAll();
    expect(bad).toMatchObject({ status: 'failed', outcome: 'failed_restored', esl_reloaded: false, code: 'RELOAD_FAILED' });
    expect(read(xmlPath)).toBe(before);
    esl.reload = '+OK [Success]';
    esl.down = true;
    const down = await redeployAll();
    expect(down).toMatchObject({ status: 'written_not_loaded', esl_reloaded: false, esl_warning: 'ESL not connected' });
    expect(esl.log).not.toContain('key-check');                 // the XML only: no executor, no key check
    expect(existsSync(xmlPath)).toBe(true);
  });
});
