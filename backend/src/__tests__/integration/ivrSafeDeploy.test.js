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

const esl = { down: false, reload: '+OK [Success]', key: 'yes', log: [], loaded: true, onReload: null, reloadGens: [] };
vi.mock('../../services/eslService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  connect: vi.fn(),
  eslCommand: vi.fn(async (cmd) => {
    esl.log.push(cmd.startsWith('lua ~') ? 'key-check' : cmd);
    if (esl.down) throw new Error('ESL not connected');
    // PR-E: the writer-lock generation each reload ran under (null = outside a lock session)
    if (cmd === 'reloadxml') esl.reloadGens.push((await import('../../services/fsWriterLock.js')).currentFsWriterGeneration());
    if (cmd === 'reloadxml') { if (esl.onReload) { const f = esl.onReload; esl.onReload = null; f(); } return esl.reload; }
    if (cmd.startsWith('lua ~')) return esl.key;
    return '';
  }),
  verifyExtensionLoaded: vi.fn(async () => ({ loaded: esl.loaded, raw: '', attempts: 1 })),
  getConferenceMemberCount: vi.fn(async () => 0),
}));

const { deployFlow, redeployAll } = await import('../../services/deploymentEngine.js');
const fsp = (await import('fs')).promises;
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
const LOST = new Set(['lock_lost', 'FS_WRITER_LOCK_LOST']);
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
  Object.assign(esl, { down: false, reload: '+OK [Success]', key: 'yes', log: [], loaded: true, onReload: null, reloadGens: [] });
  vi.restoreAllMocks();
  ivrLockLimits.waitMs = 45000;
});

// PR-E rollback boundary: FS-CC's files in the same FreeSWITCH folders (its queue file, hours and overflow files). Every
// rollback test checks they are byte-identical afterwards.
const FSCC_FILES = {
  [`${scratch}/conf/autoload_configs/callcenter.conf.xml`]: '<configuration name="callcenter.conf"><queues/></configuration>\n',
  [`${scratch}/scripts/schedules/q1.hrs`]: 'mon 08:00-17:00\n',
  [`${scratch}/scripts/overflow/q1.ovf`]: 'overflow=1000\n',
  [`${scratch}/dialplan/schedules/q1.hrs`]: 'tue 08:00-17:00\n',
};
function placeFsccFiles() {
  for (const [p, text] of Object.entries(FSCC_FILES)) { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, text); }
  return Object.fromEntries(Object.keys(FSCC_FILES).map((p) => [p, statSync(p).ino]));
}
function expectFsccUntouched(inodes) {
  for (const [p, text] of Object.entries(FSCC_FILES)) {
    expect([p, read(p)]).toEqual([p, text]);
    expect([p, statSync(p).ino]).toEqual([p, inodes[p]]);                 // not replaced either
  }
}
/** Runs hook(target) right after each fs.promises.rename whose target ends with suffix (armed only). */
function afterRename(suffix, hook) {
  const orig = fsp.rename;
  const state = { armed: false, fired: 0 };
  vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
    const r = await orig.call(fsp, from, to);
    if (state.armed && String(to).endsWith(suffix)) { state.fired++; await hook(String(to)); }
    return r;
  });
  return state;
}
const bumpFence = () => {
  const dir = process.env.FS_WRITER_LOCK_DIR;
  writeFileSync(`${dir}/.fs-writer.fence`, `${Number(readFileSync(`${dir}/.fs-writer.fence`, 'utf8')) + 1}\n`);
};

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
    esl.log = [];
    const report = await deploy();
    // PR-E review R2: a partial restore is "recovery required" (audited); no restore reload of an inconsistent set
    expect(report.outcome).toBe('recovery_required');
    expect(report.code).toBe('IVR_RECOVERY_REQUIRED');
    expect(report.rollback).toMatchObject({ recovery_required: true, complete: false, reload: null });
    const said = report.errors.join(' ');
    expect(said).toMatch(/could not put the previous enrs_ivr\.xml back\. Put back: ivr_executor\.lua\. Not put back: enrs_ivr\.xml \(changed\)/);
    expect(said).toMatch(/Recovery required: FS-ENRS did not reload FreeSWITCH, which keeps running its previous configuration/);
    expect(said).toMatch(/Ask the server operator to check enrs_ivr\.xml on the FreeSWITCH server now/);
    expect(said).not.toMatch(/calls are not affected/);
    expect(esl.log.filter(c => c === 'reloadxml')).toHaveLength(1);
    expect((await lastAudit()).action).toBe('ivr.deploy.recovery_required');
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

describe('PR-E owner decision: a broken reload always puts FS-ENRS\'s own previous files back (F15)', () => {
  it('own files valid, another file broken → both FS-ENRS files back, the message says the fault is probably elsewhere, the original answer kept; FS-CC files untouched', async () => {
    expect((await deploy()).status).toBe('success');
    const beforeLua = read(luaPath); const beforeXml = read(xmlPath);
    const fscc = placeFsccFiles();
    mkdirSync(`${scratch}/conf`, { recursive: true });
    writeFileSync(`${scratch}/conf/broken_other.xml`, '<include><oops></include>');
    esl.reload = '+OK [[error near line 1]: unexpected closing tag </include>]\n';
    esl.log = [];
    const report = await deploy();
    expect(report.status).toBe('failed');
    expect(report.outcome).toBe('failed_restored');
    expect(report.code).toBe('RELOAD_FAILED');
    expect(report.reload_error).toBe('+OK [[error near line 1]: unexpected closing tag </include>]');   // FreeSWITCH's own answer
    expect(report.rollback).toMatchObject({ complete: true, recovery_required: false, reload: 'broken',
      restored: [{ file: 'enrs_ivr.xml', restored: true }, { file: 'ivr_executor.lua', restored: true }] });
    const said = report.errors.join(' ');
    expect(said).toMatch(/FreeSWITCH refused the new IVR dialplan \(\+OK \[\[error near line 1\]/);          // the deploy failure …
    expect(said).toMatch(/own new IVR files were valid, so the fault is probably in a file FS-ENRS does not manage/);
    expect(report.reload_fault).toBe('other_file');                          // review R3: the converse case
    expect(said).toMatch(/put the previous IVR files back/);                                           // … and the rollback, both said
    expect(read(luaPath)).toBe(beforeLua);
    expect(read(xmlPath)).toBe(beforeXml);
    expect(esl.log.filter(c => c === 'reloadxml')).toHaveLength(2);       // the reload, then the restore reload
    expect(read(`${scratch}/conf/broken_other.xml`)).toBe('<include><oops></include>');   // never touched
    expectFsccUntouched(fscc);
    expect((await rows())['ivr-dialplan'].state).toBe('restored');
    const audit = await lastAudit();
    expect(audit.action).toBe('ivr.deploy.failed_restored');
    expect(audit.details).toMatchObject({ reload_error: expect.stringContaining('error near line 1'), reload_fault: 'other_file',
      rollback: expect.objectContaining({ complete: true }) });
    rmSync(`${scratch}/conf/broken_other.xml`);
  });

  it('"-ERR" (no own-file problem either) → restored too; FS-CC files untouched', async () => {
    expect((await deploy()).status).toBe('success');
    const beforeXml = read(xmlPath);
    const fscc = placeFsccFiles();
    esl.reload = '-ERR broken';
    const report = await deploy();
    expect(report.outcome).toBe('failed_restored');
    expect(report.reload_error).toBe('-ERR broken');
    expect(read(xmlPath)).toBe(beforeXml);
    expectFsccUntouched(fscc);
  });
});

describe('PR-E owner decision: the writer lock lost DURING the rollback (failure injection)', () => {
  it('fence bumped after the first restore rename → the second file is not put back, no restore reload, recovery required (audited); FS-CC untouched', async () => {
    expect((await deploy()).status).toBe('success');
    const beforeXml = read(xmlPath);
    const fscc = placeFsccFiles();
    esl.reload = '+OK [error near line 7]';
    const spy = afterRename('/enrs_ivr.xml', async () => { bumpFence(); });
    let newLua;
    esl.onReload = () => { newLua = read(luaPath); spy.armed = true; };     // only the restore renames after the reload
    esl.log = [];
    const report = await deploy();
    expect(spy.fired).toBe(1);
    expect(report.outcome).toBe('recovery_required');
    expect(report.code).toBe('IVR_RECOVERY_REQUIRED');
    expect(report.rollback).toMatchObject({ recovery_required: true, complete: false, reload: null,
      restored: [{ file: 'enrs_ivr.xml', restored: true }, { file: 'ivr_executor.lua', restored: false }] });
    expect(LOST.has(report.rollback.restored[1].reason)).toBe(true);
    expect(read(xmlPath)).toBe(beforeXml);                                  // the first one was put back (while still held)
    expect(read(luaPath)).toBe(newLua);                                     // the second one was not touched after the loss
    expect(esl.log.filter(c => c === 'reloadxml')).toHaveLength(1);         // no restore reload by a displaced owner
    expect(report.errors.join(' ')).toMatch(/Recovery required: ask the server operator to check these files/);
    expect(report.errors.join(' ')).toMatch(/Not put back: ivr_executor\.lua/);
    expect(report.reload_error).toBe('+OK [error near line 7]');
    expect((await lastAudit()).action).toBe('ivr.deploy.recovery_required');
    expect((await rows())['ivr-dialplan'].state).toBe('failed');
    expectFsccUntouched(fscc);
  });

  it('fence bumped after the last restore rename (before the restore reload) → both files back, no restore reload, recovery required', async () => {
    expect((await deploy()).status).toBe('success');
    const beforeLua = read(luaPath); const beforeXml = read(xmlPath);
    const fscc = placeFsccFiles();
    esl.reload = '+OK [error near line 8]';
    const spy = afterRename('/ivr_executor.lua', async () => { bumpFence(); });
    esl.onReload = () => { spy.armed = true; };
    esl.log = [];
    const report = await deploy();
    expect(report.outcome).toBe('recovery_required');
    expect(report.rollback).toMatchObject({ recovery_required: true, reload: null,
      restored: [{ file: 'enrs_ivr.xml', restored: true }, { file: 'ivr_executor.lua', restored: true }] });
    expect(read(xmlPath)).toBe(beforeXml);
    expect(read(luaPath)).toBe(beforeLua);
    expect(esl.log.filter(c => c === 'reloadxml')).toHaveLength(1);
    expectFsccUntouched(fscc);
  });

  it('the lock holder child is killed after the first restore rename → nothing more is put back or reloaded, recovery required', async () => {
    expect((await deploy()).status).toBe('success');
    const fscc = placeFsccFiles();
    esl.reload = '+OK [error near line 9]';
    const lock = await import('../../services/fsWriterLock.js');
    const spy = afterRename('/enrs_ivr.xml', async () => {
      const kids = (p) => { try { return readFileSync(`/proc/${p}/task/${p}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number); } catch { return []; } };
      const flock = kids(process.pid).find((p) => { try { return readFileSync(`/proc/${p}/comm`, 'utf8').trim() === 'flock'; } catch { return false; } });
      for (const p of [...kids(flock), flock]) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
      for (const until = Date.now() + 5000; lock.currentFsWriterGeneration() !== null && Date.now() < until;) await new Promise((r) => setTimeout(r, 10));
    });
    esl.onReload = () => { spy.armed = true; };
    esl.log = [];
    const report = await deploy();
    expect(spy.fired).toBe(1);
    expect(report.outcome).toBe('recovery_required');
    expect(report.rollback.restored[0]).toMatchObject({ file: 'enrs_ivr.xml', restored: true });
    expect(report.rollback.restored[1]).toMatchObject({ file: 'ivr_executor.lua', restored: false });
    expect(esl.log.filter(c => c === 'reloadxml')).toHaveLength(1);
    expectFsccUntouched(fscc);
    expect((await lock.getWriterLockState()).held).toBe(false);             // nothing left held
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

describe('PR-E: IVR deploy and redeployAll write and reload inside the shared FreeSWITCH writer lock', () => {
  it('every reloadxml (deploy, restore, redeployAll) runs inside a lock session; none is left held', async () => {
    const lock = await import('../../services/fsWriterLock.js');
    expect((await deploy()).status).toBe('success');
    esl.reload = '-ERR no reply';
    expect((await deploy()).outcome).toBe('failed_restored');      // reload + restore reload
    esl.reload = '+OK [Success]';
    expect((await redeployAll()).status).toBe('success');
    expect(esl.reloadGens.length).toBeGreaterThanOrEqual(4);
    expect(esl.reloadGens.every((g) => Number.isInteger(g) && g > 0)).toBe(true);
    expect(lock.currentFsWriterGeneration()).toBeNull();
    expect((await lock.getWriterLockState()).held).toBe(false);
  });

  it('FS-CC holds the lock: the deploy is refused in plain words, no file is changed, FreeSWITCH is not reloaded', async () => {
    const lock = await import('../../services/fsWriterLock.js');
    expect((await deploy()).status).toBe('success');
    const beforeXml = read(xmlPath);
    const beforeLua = read(luaPath);
    const lockDir = process.env.FS_WRITER_LOCK_DIR;
    const { spawn } = await import('child_process');
    const holder = spawn('sh', ['-c', 'exec 9>>"$1"; flock -x 9; exec sleep 30', 'holder', `${lockDir}/.fs-writer.lock`], { stdio: 'ignore' });   // one process: the kill frees the lock
    const saved = { ...lock.lockLimits };
    try {
      await new Promise((r) => setTimeout(r, 300));
      writeFileSync(`${lockDir}/.fs-writer.owner.json`, JSON.stringify({ v: 1, product: 'fs-cc', purpose: 'queue export', acquired_at: new Date().toISOString() }));
      Object.assign(lock.lockLimits, { waitMs: 400, retryMinMs: 20, retryMaxMs: 40 });
      esl.log = [];
      const out = await deploy().then((v) => ({ v }), (e) => ({ e }));
      const said = JSON.stringify(out.v ?? { message: out.e.message, body: out.e.httpBody, code: out.e.code });
      expect(said).toContain('FS_WRITER_LOCK_BUSY');
      expect(said).toContain('FS-CC (queue export)');
      expect(read(xmlPath)).toBe(beforeXml);
      expect(read(luaPath)).toBe(beforeLua);
      expect(esl.log).not.toContain('reloadxml');
    } finally {
      Object.assign(lock.lockLimits, saved);
      holder.kill('SIGKILL');
      await new Promise((r) => holder.on('exit', r));
      rmSync(`${lockDir}/.fs-writer.owner.json`, { force: true });
    }
  });
});

describe('PR-E review (QA): lock loss and a really broken own file in the middle of a deploy', () => {
  it('takeover during reloadxml (a higher fence): no restore rename, exactly one reloadxml, the files stay as written, recovery required', async () => {
    expect((await deploy()).status).toBe('success');
    const fscc = placeFsccFiles();
    esl.reload = '+OK [error near line 5]';                                  // broken → the rollback would run
    esl.log = [];
    let written;
    esl.onReload = () => { written = { xml: read(xmlPath), lua: read(luaPath) }; bumpFence(); };   // FS-CC took over meanwhile
    const res = await deploy();
    expect(esl.log.filter((c) => c === 'reloadxml')).toHaveLength(1);       // no restore reload
    expect(read(xmlPath)).toBe(written.xml);                                 // nothing renamed back
    expect(read(luaPath)).toBe(written.lua);
    expect(res.status).toBe('failed');
    expect(res.outcome).toBe('recovery_required');
    expect(res.rollback.restored).toEqual([
      { file: 'enrs_ivr.xml', restored: false, reason: 'lock_lost' },
      { file: 'ivr_executor.lua', restored: false, reason: 'not_attempted_lock_lost' },
    ]);
    expect(res.errors.join(' ')).toMatch(/FreeSWITCH refused the new IVR dialplan .*lost the FreeSWITCH writer lock while putting its previous IVR files back/);
    expect(res.errors.join(' ')).toMatch(/Not put back: enrs_ivr\.xml, ivr_executor\.lua\. Recovery required/);
    expectFsccUntouched(fscc);
  });

  it('the real own-file check (no stub) finds FS-ENRS\'s own enrs_ivr.xml broken → the restore path runs (not the "other file" branch)', async () => {
    expect((await deploy()).status).toBe('success');
    const beforeLua = read(luaPath);
    esl.reload = '+OK [error near line 2]';
    esl.log = [];
    let broken;
    esl.onReload = () => {                                                  // the just-written file turns out broken
      broken = read(xmlPath).replace('</include>', '</includ>>');
      writeFileSync(xmlPath, broken);
    };
    const res = await deploy();
    expect(res.code).toBe('IVR_RECOVERY_REQUIRED');                         // partial restore (review R2)
    expect(res.outcome).toBe('recovery_required');
    expect(res.reload_fault).toBe('own_file');                              // review R3: the own file was the bad one …
    expect(res.errors.join(' ')).not.toMatch(/fault is probably in a file FS-ENRS does not manage/);   // … so not said
    expect((await lastAudit()).details).toMatchObject({ reload_fault: 'own_file' });
    expect(res.steps.some((s) => s.name === 'restore_previous_files')).toBe(true);
    // The restore ran for both files. enrs_ivr.xml was changed after FS-ENRS wrote it (by the corruption above), so the
    // restore leaves it alone and says so — it never overwrites a file it did not just write; the executor is put back.
    expect(res.restored).toEqual([{ file: 'enrs_ivr.xml', restored: false, reason: 'changed' }, { file: 'ivr_executor.lua', restored: true, how: 'backup' }]);
    expect(res.errors.join(' ')).toContain('could not put the previous enrs_ivr.xml back');
    expect(read(xmlPath)).toBe(broken);
    expect(read(luaPath)).toBe(beforeLua);
    rmSync(xmlPath);                                                         // next tests start from a clean dialplan
  });
});

describe('PR-E review R1: an unexpected error during the rollback is never reported as a complete restore', () => {
  it('the first restore throws → it is recorded, the rest is "not_attempted", no restore reload, recovery required', async () => {
    expect((await deploy()).status).toBe('success');
    const fscc = placeFsccFiles();
    esl.reload = '+OK [error near line 4]';
    const orig = fsp.lstat;
    let armed = false; let thrown = 0;
    vi.spyOn(fsp, 'lstat').mockImplementation(async (p, ...rest) => {
      if (armed && String(p).endsWith('/enrs_ivr.xml') && thrown === 0) {
        thrown++;
        return { isFile: () => { throw new Error('injected failure'); } };   // escapes restoreManagedFile
      }
      return orig.call(fsp, p, ...rest);
    });
    esl.onReload = () => { armed = true; };
    esl.log = [];
    const res = await deploy();
    expect(thrown).toBe(1);
    expect(res.outcome).toBe('recovery_required');
    expect(res.rollback).toMatchObject({ complete: false, recovery_required: true, reload: null });
    expect(res.rollback.restored).toEqual([
      { file: 'enrs_ivr.xml', restored: false, reason: 'error', error: 'injected failure' },
      { file: 'ivr_executor.lua', restored: false, reason: 'not_attempted' },
    ]);
    expect(esl.log.filter((c) => c === 'reloadxml')).toHaveLength(1);
    expect((await lastAudit()).action).toBe('ivr.deploy.recovery_required');
    expectFsccUntouched(fscc);
  });
});
