/**
 * D-2 — a deleted gateway is removed from FreeSWITCH and its name released (real PostgreSQL, real SIP
 * profile folder in a temp dir, fake FreeSWITCH fixtures/fakeSofia.js). Plan:
 * FS-ENGINEERING/feature-briefs/0G1_D2_GATEWAY_CLEANUP_PLAN.md §5; contract GLOBAL_GATEWAY_NAME_UNIQUENESS.md §6.
 *
 *  CL-1  AC1/AC2 delete removes + releases + audits; another tenant is refused until the release commits,
 *        then can create; a re-created same-tenant gateway deploys after the retry (R-5, R-8)
 *  CL-2  AC3 R-1: an active deployed row keeps everything; an active never-deployed row does not block
 *  CL-3  AC8 in use by name (same tenant, case/space-insensitive) per kind → waiting; other tenant → log only
 *  CL-4  AC12 retry: RBAC, tenant scope, All Tenants, by id only, idempotent; held list; never-deployed delete
 *  CL-5  AC7 / §6 deadlock table: locks busy, deploy during the removal, two deleted rows released together
 *  CL-6  AC5/AC10/AC13 R-9 no file; crash leftover backup; only the gateway's own file is touched
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, renameSync, chmodSync, statSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomBytes } from 'crypto';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';

const scratch = mkdtempSync(path.join(tmpdir(), 'gw-cleanup-'));
const profiles = path.join(scratch, 'sip_profiles').replace(/\\/g, '/');
process.env.FS_CONF_DIR        = path.join(scratch, 'conf').replace(/\\/g, '/');
process.env.FS_SIP_PROFILE_DIR = profiles;
process.env.FS_DIALPLAN_DIR    = path.join(scratch, 'dialplan').replace(/\\/g, '/');
process.env.FS_SCRIPT_DIR      = path.join(scratch, 'scripts').replace(/\\/g, '/');
process.env.FS_SOUND_DIR       = path.join(scratch, 'sounds').replace(/\\/g, '/');
process.env.FS_RECORDING_DIR   = path.join(scratch, 'recordings').replace(/\\/g, '/');
// 0-G2: a new trunk password is stored encrypted and needs the key file; a generated test key, never a real one.
writeFileSync(path.join(scratch, 'gateway.key'), randomBytes(32).toString('hex'), { mode: 0o400 });
process.env.GATEWAY_KEY_FILE = path.join(scratch, 'gateway.key');

const { createFakeSofia } = await import('../fixtures/fakeSofia.js');
const ext = path.join(profiles, 'external').replace(/\\/g, '/');
const sofia = createFakeSofia(ext);
const onCommand = { hook: null };
const eslCommand = vi.fn(async (cmd) => { const out = await sofia.command(cmd); if (onCommand.hook) await onCommand.hook(cmd); return out; });
vi.mock('../../services/eslService.js', async (importOriginal) => ({ ...(await importOriginal()), eslCommand }));

const { default: request } = await import('supertest');
const { default: bcrypt }  = await import('bcryptjs');
const { default: server }  = await import('../../../server.js');
const { query, pool }      = await import('../../db/pool.js');
const { deployLimits }     = await import('../../services/gatewayRuntime.js');
const { CLEANUP_FILE_LEFT } = await import('../../services/gatewayRemoval.js');

const TS = Date.now();
const N = (tag) => `rm_${tag}_${TS}`;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const userIds = [];
const tok = {};
let tenantA, tenantB, orgA, orgB;
const TAKEN = 'GATEWAY_NAME_TAKEN';

async function makeUser(tag, role, tenantId) {
  const email = `rm-${tag}-${TS}@test.local`;
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
     VALUES ($1,$2,$3,$4,true,'Gateway Cleanup Test') RETURNING id`,
    [email, await bcrypt.hash('Test1234!', 4), role, tenantId]);
  userIds.push(u.id);
  return (await request(server).post('/api/v1/auth/login').send({ email, password: 'Test1234!' })).body.token;
}
const create = (t, name, extra = {}) => request(server).post('/api/v1/gateways').set(auth(t))
  .send({ name, host: '10.0.0.5', register: false, password: `pw-${TS}`, ...extra });
const deploy = (id, t = tok.adminA) => request(server).post(`/api/v1/gateways/${id}/deploy`).set(auth(t)).send({});
const del = (id, t = tok.adminA) => request(server).delete(`/api/v1/gateways/${id}`).set(auth(t));
const retry = (id, t = tok.adminA, q = '') => request(server).post(`/api/v1/gateways/${id}/remove-from-server${q}`).set(auth(t)).send({});
const held = (t, q = '') => request(server).get(`/api/v1/gateways/held${q}`).set(auth(t));
const row = async (id) => (await query(`SELECT * FROM sip_gateways WHERE id = $1`, [id])).rows[0];
const fileOf = (name) => `${ext}/${name}.xml`;
const markDeletedOnly = (id) => query(`UPDATE sip_gateways SET deleted_at = now(), is_active = false WHERE id = $1`, [id]);   // as before D-2
const fsActions = () => eslCommand.mock.calls.map(c => c[0]).filter(c => !c.startsWith('sofia status'));
async function deployed(t, name, extra) {
  const c = await create(t, name, extra);
  expect(c.status).toBe(201);
  const d = await deploy(c.body.id, t);
  expect(d.body).toMatchObject({ status: 'success', verified: true });
  return c.body;
}

beforeAll(async () => {
  await query(`DELETE FROM gateway_ownership_grants`);
  await query(`DELETE FROM freeswitch_servers`);
  const mkTenant = async (tag) => (await query(
    `INSERT INTO tenants (name, code, is_active) VALUES ($1,$2,true) RETURNING id`, [`RM-${tag}-${TS}`, `rm-${tag}-${TS}`])).rows[0].id;
  tenantA = await mkTenant('a');
  tenantB = await mkTenant('b');
  ({ rows: [{ id: orgA }] } = await query(`INSERT INTO organizations (name, tenant_id) VALUES ('RM Org A',$1) RETURNING id`, [tenantA]));
  ({ rows: [{ id: orgB }] } = await query(`INSERT INTO organizations (name, tenant_id) VALUES ('RM Org B',$1) RETURNING id`, [tenantB]));
  tok.super      = await makeUser('super', 'SUPER_ADMIN', null);
  tok.adminA     = await makeUser('admin-a', 'ADMIN', tenantA);
  tok.adminB     = await makeUser('admin-b', 'ADMIN', tenantB);
  tok.supervisor = await makeUser('supervisor-a', 'SUPERVISOR', tenantA);
  mkdirSync(ext, { recursive: true });
  mkdirSync(path.join(profiles, 'internal'), { recursive: true });
  // dedicated server (model B), adopted: deploys and removals are allowed
  await query(`INSERT INTO freeswitch_servers (name, deployment_model, adopted_at) VALUES ('rm-test','B',now())`);
});

afterAll(async () => {
  await query(`DELETE FROM ens_campaigns WHERE organization_id = ANY($1)`, [[orgA, orgB]]);
  await query(`DELETE FROM ens_configurations WHERE tenant_id = ANY($1)`, [[tenantA, tenantB]]);
  await query(`DELETE FROM ers_configurations WHERE tenant_id = ANY($1)`, [[tenantA, tenantB]]);
  await query(`DELETE FROM freeswitch_servers`);
  await query(`DELETE FROM audit_logs WHERE user_id = ANY($1)`, [userIds]);
  await query(`DELETE FROM sip_gateways WHERE tenant_id = ANY($1)`, [[tenantA, tenantB]]);
  await query(`DELETE FROM users WHERE id = ANY($1)`, [userIds]);
  await query(`DELETE FROM organizations WHERE id = ANY($1)`, [[orgA, orgB]]);
  await query(`DELETE FROM tenants WHERE id = ANY($1)`, [[tenantA, tenantB]]);
  rmSync(scratch, { recursive: true, force: true });
});

describe('CL-1: delete removes the gateway and frees its name (AC1, AC2)', () => {
  it('removed: file gone, FreeSWITCH no longer runs it, released, audited; tenant B refused until the release commits', async () => {
    const g = await deployed(tok.adminA, N('ac1'));
    expect(sofia.loaded.has(g.name)).toBe(true);
    expect((await create(tok.adminB, g.name)).body.code).toBe(TAKEN);

    let duringRemoval = null;
    onCommand.hook = async (cmd) => {
      if (cmd.includes('killgw')) duringRemoval = (await create(tok.adminB, g.name)).body.code;   // release not committed yet
    };
    let res;
    try { res = await del(g.id); } finally { onCommand.hook = null; }
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true, runtime: 'removed', reason: 'Removed from FreeSWITCH.', warnings: [] });
    expect(duringRemoval).toBe(TAKEN);
    expect(existsSync(fileOf(g.name))).toBe(false);
    expect(readdirSync(ext).some(f => f.startsWith(`.${g.name}.xml.`))).toBe(false);   // backup deleted
    expect(sofia.loaded.has(g.name)).toBe(false);
    expect((await sofia.command(`sofia status gateway ${g.name}`))).toMatch(/Invalid Gateway/);
    const r = await row(g.id);
    expect(r.runtime_released_at).not.toBeNull();
    const { rows: [a] } = await query(`SELECT * FROM audit_logs WHERE action = 'gateway.runtime_removed' AND entity_id = $1`, [String(g.id)]);
    expect(a.details).toMatchObject({ name: g.name, gateway_ids: [g.id], content_match: 'deployed_checksum', file_moved: true });
    expect(JSON.stringify(a.details)).not.toContain(`pw-${TS}`);
    expect((await create(tok.adminB, g.name)).status).toBe(201);                         // after the release: allowed
  });

  it('a re-created gateway of the same tenant: deploy refused (R-8) until the retry removed the old one, then it deploys', async () => {
    const g = await deployed(tok.adminA, N('ac2'));
    await markDeletedOnly(g.id);                                       // deleted before D-2
    const again = await create(tok.adminA, g.name, { host: '10.0.0.77' });
    expect(again.status).toBe(201);
    const refused = await deploy(again.body.id);
    expect(refused.body.code).toBe('PREVIOUS_GATEWAY_STILL_ON_SERVER');
    expect(refused.body.error).toContain('section "Deleted — still on FreeSWITCH"');
    // R-1: the active, never-deployed row does not block. During the removal its deploy waits / is refused (§6).
    let deployDuring = null;
    onCommand.hook = async (cmd) => { if (cmd.includes('killgw')) deployDuring = (await deploy(again.body.id)).body.code; };
    let r;
    try { r = await retry(g.id); } finally { onCommand.hook = null; }
    expect(r.body).toMatchObject({ id: g.id, runtime: 'removed' });
    expect(deployDuring).toBe('GATEWAY_DEPLOY_RUNNING');
    const ok = await deploy(again.body.id);
    expect(ok.body).toMatchObject({ status: 'success', verified: true });
    expect(readFileSync(fileOf(g.name), 'utf8')).toContain('10.0.0.77');
    expect(sofia.loaded.get(g.name).proxy).toMatch(/^10\.0\.0\.77:/);
  });
});

describe('CL-2: R-1 — an active deployed gateway of the name keeps everything (AC3)', () => {
  it('kept with that gateway as reason; nothing removed or released; FreeSWITCH not changed', async () => {
    const name = N('r1');
    const { rows: [old] } = await query(
      `INSERT INTO sip_gateways (tenant_id, name, host, is_active, last_deployed_at, deleted_at)
       VALUES ($1,$2,'10.0.0.5',false, now() - interval '2 hours', now() - interval '90 minutes') RETURNING id`, [tenantA, name]);
    const { rows: [cur] } = await query(
      `INSERT INTO sip_gateways (tenant_id, name, host, register, is_active, last_deployed_at)
       VALUES ($1,$2,'10.0.0.66',false,true, now() - interval '1 hour') RETURNING id`, [tenantA, name]);
    expect((await deploy(cur.id)).body.status).toBe('success');
    const before = readFileSync(fileOf(name), 'utf8');
    eslCommand.mockClear();
    const r = await retry(old.id);
    expect(r.body).toMatchObject({ runtime: 'kept', reason: expect.stringContaining(`in use by the active gateway "${name}"`) });
    expect(eslCommand).not.toHaveBeenCalled();
    expect(readFileSync(fileOf(name), 'utf8')).toBe(before);
    expect((await row(old.id)).runtime_released_at).toBeNull();
    expect((await row(old.id)).deploy_message).toBe(r.body.reason);
  });
});

describe('CL-3: still dialled by name (AC8)', () => {
  it('same tenant, case- and space-insensitive, per kind → waiting with the configuration; other tenant only logged', async () => {
    const g = await deployed(tok.adminA, N('use'));
    await markDeletedOnly(g.id);
    const spaced = `  ${g.name.toUpperCase()} `;
    const { rows: [ens] } = await query(
      `INSERT INTO ens_configurations (organization_id, tenant_id, name, is_active, gateway_override) VALUES ($1,$2,'RM ENS A',true,$3) RETURNING id`,
      [orgA, tenantA, spaced]);
    let r = await retry(g.id);
    expect(r.body).toMatchObject({ runtime: 'waiting', reason: expect.stringContaining('emergency notification configuration "RM ENS A"') });
    expect(existsSync(fileOf(g.name))).toBe(true);

    await query(`UPDATE ens_configurations SET gateway_override = NULL, sip_gateway = $2 WHERE id = $1`, [ens.id, spaced]);
    expect((await retry(g.id)).body.reason).toContain('"RM ENS A"');

    await query(`UPDATE ens_configurations SET sip_gateway = NULL WHERE id = $1`, [ens.id]);
    const { rows: [ers] } = await query(
      `INSERT INTO ers_configurations (organization_id, tenant_id, name, is_active, gateway_override) VALUES ($1,$2,'RM ERS A',true,$3) RETURNING id`,
      [orgA, tenantA, g.name]);
    expect((await retry(g.id)).body.reason).toContain('emergency response configuration "RM ERS A"');
    await query(`UPDATE ers_configurations SET gateway_override = NULL WHERE id = $1`, [ers.id]);

    const { rows: [camp] } = await query(
      `INSERT INTO ens_campaigns (ens_configuration_id, organization_id, triggered_via, total_destinations, status)
       VALUES ($1,$2,'UI',1,'running') RETURNING id`, [ens.id, orgA]);
    await query(`INSERT INTO ens_campaign_destinations (campaign_id, phone_number, status, gateway_name) VALUES ($1,'5551000','queued',$2)`,
      [camp.id, spaced]);
    expect((await retry(g.id)).body.reason).toMatch(/campaign of "RM ENS A" is still calling/);
    await query(`UPDATE ens_campaigns SET status = 'completed' WHERE id = $1`, [camp.id]);

    // another tenant's setting naming it: not blocking, not shown
    await query(`INSERT INTO ens_configurations (organization_id, tenant_id, name, is_active, gateway_override) VALUES ($1,$2,'RM ENS B secret',true,$3)`,
      [orgB, tenantB, g.name]);
    r = await retry(g.id);
    expect(r.body.runtime).toBe('removed');
    expect(JSON.stringify(r.body)).not.toContain('RM ENS B');
    expect(existsSync(fileOf(g.name))).toBe(false);
  });
});

describe('CL-4: retry rights, scope and idempotency (AC12); held list; never-deployed delete', () => {
  it('ADMIN own rows only, other tenant 404, lower roles 403, SUPER_ADMIN in All Tenants mode; idempotent', async () => {
    const g = await deployed(tok.adminA, N('rbac'));
    await markDeletedOnly(g.id);
    expect((await held(tok.adminA)).body.gateways).toEqual(expect.arrayContaining([expect.objectContaining({ id: g.id, name: g.name })]));
    expect((await held(tok.adminB)).body.gateways.map(x => x.id)).not.toContain(g.id);
    expect((await held(tok.super)).body.gateways.map(x => x.id)).toContain(g.id);
    expect((await held(tok.supervisor)).status).toBe(403);

    expect((await retry(g.id, tok.adminB)).status).toBe(404);
    expect((await retry(g.id, tok.supervisor)).status).toBe(403);
    expect((await retry('abc', tok.adminA)).status).toBe(404);
    expect(existsSync(fileOf(g.name))).toBe(true);
    const r = await retry(g.id, tok.super);                                     // All Tenants mode
    expect(r.body).toMatchObject({ id: g.id, runtime: 'removed' });
    const again = await retry(g.id, tok.super);
    expect(again.body).toMatchObject({ runtime: 'released' });
    expect((await held(tok.adminA)).body.gateways.map(x => x.id)).not.toContain(g.id);

    const active = await create(tok.adminA, N('rbac_active'));
    expect((await retry(active.body.id)).status).toBe(404);                     // only deleted rows, by id
  });

  it('a never-deployed gateway: delete answers runtime null and FreeSWITCH is not asked (AC11)', async () => {
    const c = await create(tok.adminA, N('never'));
    eslCommand.mockClear();
    const r = await del(c.body.id);
    expect(r.body).toEqual({ deleted: true, runtime: null, reason: null, warnings: [] });
    expect(eslCommand).not.toHaveBeenCalled();
  });

  it('the list API carries deploy_state and deploy_message', async () => {
    const c = await create(tok.adminA, N('list'));
    const l = await request(server).get('/api/v1/gateways').set(auth(tok.adminA));
    expect(l.body.gateways.find(x => x.id === c.body.id)).toMatchObject({ deploy_state: 'never', deploy_message: null });
  });
});

describe('CL-5: locks and the deadlock table (AC7, §6)', () => {
  it('the name lock is held (a deploy of the name) → "try again" at once, nothing changed', async () => {
    const g = await deployed(tok.adminA, N('busy'));
    await markDeletedOnly(g.id);
    const deployer = await pool.connect();
    try {
      await deployer.query(`SELECT pg_advisory_lock(hashtext('fs-enrs:gateway-deploy'), hashtext(lower($1)))`, [g.name]);
      const t0 = Date.now();
      const r = await retry(g.id);
      expect(r.body).toMatchObject({ runtime: 'waiting', reason: expect.stringMatching(/Try again in a minute/) });
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally {
      await deployer.query(`SELECT pg_advisory_unlock_all()`).catch(() => {});
      deployer.release();
    }
    expect(existsSync(fileOf(g.name))).toBe(true);
    expect((await row(g.id)).runtime_released_at).toBeNull();
    expect((await retry(g.id)).body.runtime).toBe('removed');
  });

  it('two deleted rows holding one name: one removal releases both (R-4)', async () => {
    const g = await deployed(tok.adminA, N('two'));
    await markDeletedOnly(g.id);
    const { rows: [older] } = await query(
      `INSERT INTO sip_gateways (tenant_id, name, host, is_active, last_deployed_at, deleted_at)
       VALUES ($1,$2,'10.0.0.5',false, now() - interval '2 days', now() - interval '1 day') RETURNING id`, [tenantA, g.name]);
    const r = await retry(older.id);                                          // either row's id works
    expect(r.body.runtime).toBe('removed');
    expect((await row(g.id)).runtime_released_at).not.toBeNull();
    expect((await row(older.id)).runtime_released_at).not.toBeNull();
  });
});

describe('CL-6: no file, crash leftover, only its own file (AC5, AC10, AC13)', () => {
  it('no file and FreeSWITCH does not run it → released without any FreeSWITCH change', async () => {
    const g = await deployed(tok.adminA, N('nofile'));
    await markDeletedOnly(g.id);
    rmSync(fileOf(g.name));
    sofia.loaded.delete(g.name);
    eslCommand.mockClear();
    const r = await retry(g.id);
    expect(r.body).toMatchObject({ runtime: 'released' });
    expect(fsActions()).toEqual(['reloadxml']);                       // FS-L1: no killgw, XML read first
  });

  it('a backup left by a crash after killgw is finished on the next attempt', async () => {
    const g = await deployed(tok.adminA, N('crash'));
    await markDeletedOnly(g.id);
    const backup = `${ext}/.${g.name}.xml.${Date.now()}.0123456789ab.removed`;
    renameSync(fileOf(g.name), backup);
    sofia.loaded.delete(g.name);
    const r = await retry(g.id);
    expect(r.body.runtime).toBe('released');
    expect(existsSync(backup)).toBe(false);
    const { rows: [a] } = await query(`SELECT details FROM audit_logs WHERE action = 'gateway.runtime_removed' AND entity_id = $1`, [String(g.id)]);
    expect(a.details.content_match).toBe('earlier_removal_finished');
  });

  it('other files in the folder and the folder itself are untouched', async () => {
    const g = await deployed(tok.adminA, N('only'));
    writeFileSync(`${ext}/customer_trunk.xml`, '<include><gateway name="customer_trunk"/></include>');
    const others = readdirSync(ext).filter(f => f !== `${g.name}.xml`).sort();
    const content = Object.fromEntries(others.map(f => [f, readFileSync(`${ext}/${f}`, 'utf8')]));
    expect((await del(g.id)).body.runtime).toBe('removed');
    expect(readdirSync(ext).sort()).toEqual(others);
    for (const f of others) expect(readFileSync(`${ext}/${f}`, 'utf8')).toBe(content[f]);
  });
});

describe('CL-7: review round 1 (B-M1, S-L2, B-L2, S-M1, B-L5, F-L3)', () => {
  const backups = (name) => readdirSync(ext).filter(f => f.startsWith(`.${name}.xml.`) && f.endsWith('.removed'));

  // root ignores folder permissions: the test is skipped (visibly) there
  it.skipIf(process.getuid?.() === 0)('B-M1/B-L2: a backup that could not be deleted is marked on both rows, listed, and deleted by the retry, which then clears both', async () => {
    const g = await deployed(tok.adminA, N('left'));
    await markDeletedOnly(g.id);
    const { rows: [older] } = await query(
      `INSERT INTO sip_gateways (tenant_id, name, host, is_active, last_deployed_at, deleted_at)
       VALUES ($1,$2,'10.0.0.5',false, now() - interval '2 days', now() - interval '1 day') RETURNING id`, [tenantA, g.name]);
    onCommand.hook = async (cmd) => { if (cmd.includes('killgw')) chmodSync(ext, 0o555); };   // the folder becomes read-only
    let r;
    try { r = await retry(g.id); } finally { onCommand.hook = null; chmodSync(ext, 0o755); }
    expect(r.body).toMatchObject({ runtime: 'removed', warnings: [expect.stringContaining('clean-up file was left')] });
    expect(backups(g.name).length).toBe(1);
    for (const id of [g.id, older.id]) {
      const x = await row(id);
      expect(x.runtime_released_at).not.toBeNull();
      expect(x.deploy_message).toBe(CLEANUP_FILE_LEFT);
    }
    const h = (await held(tok.adminA)).body.gateways.filter(x => x.name === g.name);
    expect(h.map(x => x.cleanup_file_left)).toEqual([true, true]);
    expect(h[0].reason).toBe(CLEANUP_FILE_LEFT);

    const again = await retry(older.id);                                       // either row
    expect(again.body).toEqual({ id: older.id, runtime: 'released', reason: expect.any(String), warnings: [] });
    expect(backups(g.name)).toEqual([]);                                       // old code: kept (release time = tx start)
    for (const id of [g.id, older.id]) expect((await row(id)).deploy_message).toBeNull();
    expect((await held(tok.adminA)).body.gateways.filter(x => x.name === g.name)).toEqual([]);
  });

  it('S-M1: a backup from an earlier tenant\'s life of the name never blocks or overwrites the next owner', async () => {
    const a = await deployed(tok.adminA, N('life'));
    const aText = readFileSync(fileOf(a.name), 'utf8');
    expect((await del(a.id)).body.runtime).toBe('removed');
    const releasedAt = (await row(a.id)).runtime_released_at.getTime();
    const stale = `${ext}/.${a.name}.xml.${releasedAt - 10}.0123456789ab.removed`;     // left from A's removal
    writeFileSync(stale, aText);
    const b = await deployed(tok.adminB, a.name, { host: '10.0.0.88' });
    const r = await del(b.id, tok.adminB);
    expect(r.body.runtime).toBe('removed');                                    // old code: kept ("from an earlier removal")
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fileOf(a.name))).toBe(false);
    expect(sofia.loaded.has(a.name)).toBe(false);
  });

  it('B-L5: the profile lock held by another gateway change → waiting at once, nothing changed', async () => {
    const g = await deployed(tok.adminA, N('profile'));
    await markDeletedOnly(g.id);
    const other = await pool.connect();
    const keep = deployLimits.profileWaitMs;
    deployLimits.profileWaitMs = 1000;
    try {
      await other.query(`SELECT pg_advisory_lock(hashtext('fs-enrs:gateway-reload'), hashtext('external'))`);
      eslCommand.mockClear();
      const r = await retry(g.id);
      expect(r.body).toMatchObject({ runtime: 'waiting', reason: expect.stringContaining('another gateway change on FreeSWITCH') });
      expect(eslCommand).not.toHaveBeenCalled();
      expect((await row(g.id)).deploy_message).toBe(r.body.reason);           // F-L3: written on the row
    } finally {
      deployLimits.profileWaitMs = keep;
      await other.query(`SELECT pg_advisory_unlock_all()`).catch(() => {});
      other.release();
    }
    expect(existsSync(fileOf(g.name))).toBe(true);
    expect((await retry(g.id)).body.runtime).toBe('removed');
  });

  it('B-L5: an interrupted removal (backup of this life, FreeSWITCH still runs it) is undone, then the retry removes it', async () => {
    const g = await deployed(tok.adminA, N('undo'));
    await markDeletedOnly(g.id);
    const backup = `${ext}/.${g.name}.xml.${Date.now() + 5}.0123456789ab.removed`;
    renameSync(fileOf(g.name), backup);                                        // crash after the move, before killgw
    const r = await retry(g.id);
    expect(r.body).toMatchObject({ runtime: 'waiting', reason: expect.stringContaining('interrupted and has been undone') });
    expect(existsSync(fileOf(g.name))).toBe(true);
    expect(existsSync(backup)).toBe(false);
    expect(sofia.loaded.has(g.name)).toBe(true);
    expect((await retry(g.id)).body.runtime).toBe('removed');
  });

  it('B-L5 / A-L3 / B-L3: an IVR flow version naming the gateway (no trailing slash, other case) gives a warning only', async () => {
    const g = await deployed(tok.adminA, N('ivr'));
    await markDeletedOnly(g.id);
    const { rows: [flow] } = await query(
      `INSERT INTO ivr_flows (tenant_id, organization_id, name, graph) VALUES ($1,$2,'RM IVR','{}') RETURNING id`, [tenantA, orgA]);
    await query(`INSERT INTO ivr_flow_versions (ivr_flow_id, version_number, graph) VALUES ($1, 1, $2)`,
      [flow.id, JSON.stringify({ nodes: { a: { type: 'bridge', config: { data: `sofia/gateway/${g.name.toUpperCase()}` } } } })]);
    try {
      const r = await retry(g.id);
      expect(r.body.runtime).toBe('removed');
      expect(r.body.warnings).toEqual([expect.stringContaining(`still names gateway "${g.name}"`)]);
    } finally {
      await query(`DELETE FROM ivr_flows WHERE id = $1`, [flow.id]);
    }
  });

  it('F-L3: a gateway deleted before D-2 with an old deploy message gets a neutral reason in the held list', async () => {
    const g = await deployed(tok.adminA, N('stale'));
    await query(`UPDATE sip_gateways SET deploy_message = 'old deploy text', updated_at = now() - interval '1 minute' WHERE id = $1`, [g.id]);
    await markDeletedOnly(g.id);
    const h = (await held(tok.adminA)).body.gateways.find(x => x.id === g.id);
    expect(h).toMatchObject({ deploy_message: null, cleanup_file_left: false, reason: expect.stringContaining('Not removed from FreeSWITCH yet') });
    expect((await retry(g.id)).body.runtime).toBe('removed');
  });

  it('S-L3: deploy_message in the gateway list is for ADMIN / SUPER_ADMIN only', async () => {
    const c = await create(tok.adminA, N('msg'));
    await query(`UPDATE sip_gateways SET deploy_message = 'refused: detail' WHERE id = $1`, [c.body.id]);
    const asAdmin = (await request(server).get('/api/v1/gateways').set(auth(tok.adminA))).body.gateways.find(x => x.id === c.body.id);
    const asSup = (await request(server).get('/api/v1/gateways').set(auth(tok.supervisor))).body.gateways.find(x => x.id === c.body.id);
    expect(asAdmin.deploy_message).toBe('refused: detail');
    expect(asSup.deploy_message).toBeNull();
  });
});

describe('CL-8: review round 2 (A2-L2, Q2-L2: R-5, AC13 folder mode)', () => {
  it('A2-L2: "busy" never overwrites a reason the admin can act on', async () => {
    const g = await deployed(tok.adminA, N('keepmsg'));
    await markDeletedOnly(g.id);
    const { rows: [ens] } = await query(
      `INSERT INTO ens_configurations (organization_id, tenant_id, name, is_active, gateway_override) VALUES ($1,$2,'RM ENS keep',true,$3) RETURNING id`,
      [orgA, tenantA, g.name]);
    const first = await retry(g.id);
    expect(first.body.reason).toContain('"RM ENS keep"');
    const holder = await pool.connect();
    try {
      await holder.query(`SELECT pg_advisory_lock(hashtext('fs-enrs:gateway-deploy'), hashtext(lower($1)))`, [g.name]);
      expect((await retry(g.id)).body.reason).toMatch(/another change to this gateway/);
    } finally {
      await holder.query(`SELECT pg_advisory_unlock_all()`).catch(() => {});
      holder.release();
    }
    expect((await row(g.id)).deploy_message).toBe(first.body.reason);           // kept
    await query(`UPDATE ens_configurations SET gateway_override = NULL WHERE id = $1`, [ens.id]);
    expect((await retry(g.id)).body.runtime).toBe('removed');
  });

  it('R-5: the same tenant re-creates the name during the removal; the removal goes on, the new gateway deploys after from an empty path; the folder mode is unchanged', async () => {
    const mode = statSync(ext).mode;
    const g = await deployed(tok.adminA, N('r5'));
    let created = null;
    onCommand.hook = async (cmd) => {
      if (cmd.includes('killgw')) created = await create(tok.adminA, g.name, { host: '10.0.0.55' });   // no deploy lock needed
    };
    let r;
    try { r = await del(g.id); } finally { onCommand.hook = null; }
    expect(created.status).toBe(201);
    expect(r.body.runtime).toBe('removed');
    expect(existsSync(fileOf(g.name))).toBe(false);                             // the new one starts from an empty path
    expect((await row(created.body.id)).last_deployed_at).toBeNull();
    const d = await deploy(created.body.id);
    expect(d.body).toMatchObject({ status: 'success', verified: true });
    expect(readFileSync(fileOf(g.name), 'utf8')).toContain('10.0.0.55');
    expect(statSync(ext).mode).toBe(mode);                                      // AC13: folder not changed
  });
});
