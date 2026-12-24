/**
 * 0-G1 Stage B — the FreeSWITCH server record, adoption and the deploy guard (M-1, audit F1).
 * (FS-ENGINEERING/feature-briefs/0G1_GAP_CLOSURE_PLAN.md, B1–B3)
 *
 *  SRV-1  only SUPER_ADMIN can see or change the server record
 *  SRV-2  no server row (fresh 054): every deploy is refused 409 SERVER_NOT_READY, no file is
 *         written, deploy_state = 'refused' with the message; saving a gateway still works
 *  SRV-3  recorded but not adopted: still refused
 *  SRV-4  inventory: legacy / edited / customer / missing, never file contents
 *  SRV-5  adoption: needs confirm, refused while an ENS campaign is queued/running/paused (D16),
 *         sets adopted_at, audited; then model B deploys
 *  SRV-6  model A: deploy needs an owner's approval for the profile; revoking it stops deploys
 *  SRV-7  one server only; every change is audited; a deleted server row counts as none
 *  SRV-8  an approval withdrawn while a deploy waits on the server lock stops that deploy
 *
 * FreeSWITCH is never contacted: the SIP profile folder is a temp folder and eslCommand is mocked.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, statSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';

const scratch = mkdtempSync(path.join(tmpdir(), 'fs-server-'));
const profiles = path.join(scratch, 'sip_profiles').replace(/\\/g, '/');
process.env.FS_CONF_DIR        = path.join(scratch, 'conf').replace(/\\/g, '/');
process.env.FS_SIP_PROFILE_DIR = profiles;
process.env.FS_DIALPLAN_DIR    = path.join(scratch, 'dialplan').replace(/\\/g, '/');
process.env.FS_SCRIPT_DIR      = path.join(scratch, 'scripts').replace(/\\/g, '/');
process.env.FS_SOUND_DIR       = path.join(scratch, 'sounds').replace(/\\/g, '/');
process.env.FS_RECORDING_DIR   = path.join(scratch, 'recordings').replace(/\\/g, '/');

// A stand-in for FreeSWITCH that behaves like the real one, incl. D-1 (rescan ignores a loaded gateway).
const { createFakeSofia } = await import('../fixtures/fakeSofia.js');
const sofia = createFakeSofia(path.join(profiles, 'external'));
const eslCommand = vi.fn((cmd) => sofia.command(cmd));
vi.mock('../../services/eslService.js', async (importOriginal) => ({ ...(await importOriginal()), eslCommand }));

const { default: request } = await import('supertest');
const { default: bcrypt }  = await import('bcryptjs');
const { default: server }  = await import('../../../server.js');
const { query, pool }      = await import('../../db/pool.js');
const { generateGatewayXml } = await import('../../utils/gatewayXmlGenerator.js');

const TS = Date.now();
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const userIds = [];
const tok = {};
let tenant, org, gw, gwLegacy, gwEdited, gwMissing, ensCfg;

async function makeUser(tag, role, tenantId) {
  const email = `srv-${tag}-${TS}@test.local`;
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
     VALUES ($1,$2,$3,$4,true,'FS Server Test') RETURNING id`,
    [email, await bcrypt.hash('Test1234!', 4), role, tenantId]);
  userIds.push(u.id);
  return (await request(server).post('/api/v1/auth/login').send({ email, password: 'Test1234!' })).body.token;
}
async function makeGateway(name, extra = {}) {
  const { rows: [g] } = await query(
    `INSERT INTO sip_gateways (tenant_id, name, host, password, is_active, last_deployed_at)
     VALUES ($1,$2,'10.0.0.5',$3,true,$4) RETURNING *`,
    [tenant, name, `pw-${TS}`, extra.deployed ? new Date() : null]);
  return g;
}
const gwRow = async (id) => (await query(`SELECT * FROM sip_gateways WHERE id = $1`, [id])).rows[0];
const deploy = (id, t = tok.super) => request(server).post(`/api/v1/gateways/${id}/deploy`).set(auth(t)).send({});
const audits = async (action) => (await query(
  `SELECT * FROM audit_logs WHERE action = $1 AND user_id = ANY($2) ORDER BY id`, [action, userIds])).rows;
const fileOf = (name) => path.posix.join(profiles, 'external', `${name}.xml`);

async function clearServers() {
  await query(`DELETE FROM gateway_ownership_grants`);
  await query(`DELETE FROM freeswitch_servers`);
}

beforeAll(async () => {
  await clearServers();
  ({ rows: [{ id: tenant }] } = await query(
    `INSERT INTO tenants (name, code, is_active) VALUES ($1,$2,true) RETURNING id`, [`SRV-${TS}`, `srv-${TS}`]));
  ({ rows: [{ id: org }] } = await query(`INSERT INTO organizations (name, tenant_id) VALUES ('SRV Org',$1) RETURNING id`, [tenant]));
  tok.super = await makeUser('super', 'SUPER_ADMIN', null);
  tok.admin = await makeUser('admin', 'ADMIN', tenant);

  gw        = await makeGateway(`srv_new_${TS}`);
  gwLegacy  = await makeGateway(`srv_legacy_${TS}`, { deployed: true });
  gwEdited  = await makeGateway(`srv_edited_${TS}`, { deployed: true });
  gwMissing = await makeGateway(`srv_missing_${TS}`, { deployed: true });

  mkdirSync(path.join(profiles, 'external'), { recursive: true });
  mkdirSync(path.join(profiles, 'internal'), { recursive: true });
  writeFileSync(fileOf(gwLegacy.name), generateGatewayXml(gwLegacy));
  writeFileSync(fileOf(gwEdited.name), generateGatewayXml(gwEdited).replace('10.0.0.5', '10.9.9.9'));
  writeFileSync(path.join(profiles, 'external', 'carrier_trunk.xml'), '<include><gateway name="carrier_trunk"><param name="password" value="CUSTOMER-SECRET"/></gateway></include>');
  writeFileSync(path.join(profiles, 'internal', 'readme.txt'), 'not xml');

  ({ rows: [{ id: ensCfg }] } = await query(
    `INSERT INTO ens_configurations (organization_id, tenant_id, name, is_active) VALUES ($1,$2,'SRV ENS',true) RETURNING id`, [org, tenant]));
});

afterAll(async () => {
  await query(`DELETE FROM ens_campaigns WHERE ens_configuration_id = $1`, [ensCfg]);
  await query(`DELETE FROM ens_configurations WHERE id = $1`, [ensCfg]);
  await clearServers();
  await query(`DELETE FROM audit_logs WHERE user_id = ANY($1)`, [userIds]);
  await query(`DELETE FROM sip_gateways WHERE tenant_id = $1`, [tenant]);
  await query(`DELETE FROM users WHERE id = ANY($1)`, [userIds]);
  await query(`DELETE FROM organizations WHERE id = $1`, [org]);
  await query(`DELETE FROM tenants WHERE id = $1`, [tenant]);
  rmSync(scratch, { recursive: true, force: true });
});

describe('SRV-1: only SUPER_ADMIN reaches the server record', () => {
  it('ADMIN gets 403 on every endpoint', async () => {
    const calls = [
      () => request(server).get('/api/v1/freeswitch-server'),
      () => request(server).put('/api/v1/freeswitch-server').send({ name: 'x', deployment_model: 'B' }),
      () => request(server).post('/api/v1/freeswitch-server/grants').send({}),
      () => request(server).delete('/api/v1/freeswitch-server/grants/1'),
      () => request(server).get('/api/v1/freeswitch-server/inventory'),
      () => request(server).post('/api/v1/freeswitch-server/adopt').send({ confirm: true }),
    ];
    for (const c of calls) expect((await c().set(auth(tok.admin))).status).toBe(403);
    expect((await request(server).get('/api/v1/freeswitch-server')).status).toBe(401);
  });
});

describe('SRV-2/3: deploys are refused until the server is recorded and adopted (M-1)', () => {
  it('no server row: GET says not ready', async () => {
    const res = await request(server).get('/api/v1/freeswitch-server').set(auth(tok.super));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ server: null, grants: [], deploy_ready: false });
    expect(res.body.waiting_for).toMatch(/Super Admin/);
  });

  it('no server row: deploy is refused 409 SERVER_NOT_READY, nothing written, state kept on the row', async () => {
    eslCommand.mockClear();
    const res = await deploy(gw.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SERVER_NOT_READY');
    expect(res.body.error).toMatch(/Calls keep working/);
    expect(existsSync(fileOf(gw.name))).toBe(false);
    expect(eslCommand).not.toHaveBeenCalled();
    const row = await gwRow(gw.id);
    expect(row.deploy_state).toBe('refused');
    expect(row.deploy_message).toMatch(/Super Admin/);
    expect(row.last_deployed_at).toBeNull();
  });

  it('a tenant ADMIN is refused the same way', async () => {
    const res = await deploy(gw.id, tok.admin);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SERVER_NOT_READY');
  });

  it('saving a gateway still works while deploys are paused', async () => {
    const res = await request(server).put(`/api/v1/gateways/${gw.id}`).set(auth(tok.admin)).send({ host: '10.0.0.6' });
    expect(res.status).toBe(200);
  });

  it('recorded (model B) but not adopted: still refused', async () => {
    const rec = await request(server).put('/api/v1/freeswitch-server').set(auth(tok.super)).send({ name: 'lab-fs', deployment_model: 'B' });
    expect(rec.status).toBe(200);
    expect(rec.body.server).toMatchObject({ name: 'lab-fs', deployment_model: 'B', adopted_at: null });
    expect(rec.body.deploy_ready).toBe(false);
    const res = await deploy(gw.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SERVER_NOT_READY');
    expect(res.body.error).toMatch(/adopt/);
    expect(existsSync(fileOf(gw.name))).toBe(false);
  });

  it('bad input is a 400', async () => {
    for (const body of [{ name: 'x', deployment_model: 'C' }, { name: '', deployment_model: 'A' }, { name: 'x', deployment_model: 'A', connection_mode: 'R' }]) {
      expect((await request(server).put('/api/v1/freeswitch-server').set(auth(tok.super)).send(body)).status).toBe(400);
    }
  });
});

describe('SRV-4: inventory', () => {
  it('classifies the gateway files and never returns their contents', async () => {
    const res = await request(server).get('/api/v1/freeswitch-server/inventory').set(auth(tok.super));
    expect(res.status).toBe(200);
    expect(res.body.readable).toBe(true);
    const kinds = Object.fromEntries(res.body.files.map(f => [f.file, f.kind]));
    expect(kinds).toMatchObject({
      [`external/${gwLegacy.name}.xml`]: 'legacy',
      [`external/${gwEdited.name}.xml`]: 'edited',
      'external/carrier_trunk.xml':      'customer',
    });
    expect(Object.keys(kinds)).not.toContain('internal/readme.txt');
    expect(res.body.missing.map(m => m.gateway_id)).toEqual([gwMissing.id]);
    expect(JSON.stringify(res.body)).not.toMatch(/CUSTOMER-SECRET|pw-\d/);
    // the customer file is not linked to any tenant's gateway
    expect(res.body.files.find(f => f.kind === 'customer')).toMatchObject({ gateway_id: null, tenant_id: null });
  });
});

describe('SRV-5: adoption', () => {
  it('needs { confirm: true }', async () => {
    expect((await request(server).post('/api/v1/freeswitch-server/adopt').set(auth(tok.super)).send({})).status).toBe(400);
  });

  it('is refused while an ENS campaign is queued, running or paused (D16)', async () => {
    for (const status of ['queued', 'running', 'paused']) {
      const { rows: [c] } = await query(
        `INSERT INTO ens_campaigns (ens_configuration_id, organization_id, triggered_via, total_destinations, status)
         VALUES ($1,$2,'UI',0,$3) RETURNING id`, [ensCfg, org, status]);
      const res = await request(server).post('/api/v1/freeswitch-server/adopt').set(auth(tok.super)).send({ confirm: true });
      expect(res.status, status).toBe(409);
      expect(res.body.code).toBe('CAMPAIGN_ACTIVE');
      expect(res.body.campaigns.map(x => x.id)).toContain(c.id);
      await query(`UPDATE ens_campaigns SET status = 'completed' WHERE id = $1`, [c.id]);
    }
    expect((await request(server).get('/api/v1/freeswitch-server').set(auth(tok.super))).body.server.adopted_at).toBeNull();
  });

  it('a file that cannot be read stops the adoption (the list would not be complete)', async () => {
    const odd = path.join(profiles, 'external', 'odd_entry.xml');
    mkdirSync(odd);   // a folder named like a gateway file cannot be read as one
    try {
      const inv = await request(server).get('/api/v1/freeswitch-server/inventory').set(auth(tok.super));
      expect(inv.body.unreadable).toEqual(['external/odd_entry.xml']);
      const res = await request(server).post('/api/v1/freeswitch-server/adopt').set(auth(tok.super)).send({ confirm: true });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVENTORY_UNREADABLE');
      expect(res.body.unreadable).toEqual(['external/odd_entry.xml']);
      expect((await request(server).get('/api/v1/freeswitch-server').set(auth(tok.super))).body.server.adopted_at).toBeNull();
    } finally { rmSync(odd, { recursive: true, force: true }); }
  });

  it('adopts, writes an audit row with the counts, then a model B deploy works', async () => {
    const before = readFileSync(fileOf(gwLegacy.name), 'utf8');
    const res = await request(server).post('/api/v1/freeswitch-server/adopt').set(auth(tok.super)).send({ confirm: true });
    expect(res.status).toBe(200);
    expect(res.body.server.adopted_at).toBeTruthy();
    expect(res.body.deploy_ready).toBe(true);
    // adoption changes no file
    expect(readFileSync(fileOf(gwLegacy.name), 'utf8')).toBe(before);
    const [a] = await audits('fs_server_adopted');
    expect(a.details).toMatchObject({ legacy: 1, edited: 1, customer: 1, missing: 1 });

    const dep = await deploy(gw.id);
    expect(dep.status).toBe(200);
    expect(dep.body.status).toBe('success');
    expect(existsSync(fileOf(gw.name))).toBe(true);
    const row = await gwRow(gw.id);
    expect(row.deploy_state).toBe('deployed');
    expect(row.deploy_message).toBeNull();
    // Stage C (F3): the file holding the SIP password is not readable by other users
    expect(statSync(fileOf(gw.name)).mode & 0o777).toBe(0o640);
  });

  it('D-1: an edited gateway is really applied in FreeSWITCH (removed, then loaded again)', async () => {
    expect(sofia.loaded.get(gw.name)?.proxy).toMatch(/:5060$/);
    await query(`UPDATE sip_gateways SET host = '10.9.9.9', port = 5099 WHERE id = $1`, [gw.id]);
    eslCommand.mockClear();
    const dep = await deploy(gw.id);
    expect(dep.status).toBe(200);
    expect(dep.body).toMatchObject({ status: 'success', verified: true, verify_message: null });
    expect(sofia.loaded.get(gw.name)).toMatchObject({ proxy: '10.9.9.9:5099', realm: '10.9.9.9' });
    const cmds = eslCommand.mock.calls.map(c => c[0]);
    expect(cmds).toContain(`sofia profile external killgw ${gw.name}`);
    expect(cmds.indexOf(`sofia profile external killgw ${gw.name}`)).toBeLessThan(cmds.indexOf('sofia profile external rescan'));
    expect(cmds.some(c => /profile external (restart|stop)/.test(c))).toBe(false);   // never the whole profile
  });

  it('D-1: deploying an unchanged gateway does not drop its registration', async () => {
    eslCommand.mockClear();
    const dep = await deploy(gw.id);
    expect(dep.body.status).toBe('success');
    expect(eslCommand.mock.calls.map(c => c[0]).some(c => c.includes('killgw'))).toBe(false);
  });

  it('D-1: "_all_" (FreeSWITCH: every gateway) cannot be created, and an old row with it is never deployed', async () => {
    const created = await request(server).post(`/api/v1/gateways?tenant_id=${tenant}`).set(auth(tok.super))
      .send({ name: '_All_', host: '10.0.0.7' });
    expect(created.status).toBe(400);
    const { rows: [bad] } = await query(
      `INSERT INTO sip_gateways (tenant_id, name, host, is_active) VALUES ($1, '_all_', '10.0.0.7', true) RETURNING id`, [tenant]);
    try {
      eslCommand.mockClear();
      const res = await deploy(bad.id);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('GATEWAY_NAME_NOT_ALLOWED');
      expect(eslCommand.mock.calls.map(c => c[0]).some(c => c.includes('killgw'))).toBe(false);
      expect(existsSync(fileOf('_all_'))).toBe(false);
    } finally { await query('DELETE FROM sip_gateways WHERE id = $1', [bad.id]); }
  });

  it('the server status shows the profile folder check (read-only)', async () => {
    const res = await request(server).get('/api/v1/freeswitch-server').set(auth(tok.super));
    expect(res.body.profile_folder).toMatchObject({ exists: true, ready: true, writable: true, world_writable: false });
  });

  it('a customer file with the gateway\'s name is left alone; the refusal is kept on the gateway (Stage C)', async () => {
    const gwClash = await makeGateway(`srv_clash_${TS}`);
    writeFileSync(fileOf(gwClash.name), '<include><gateway name="theirs"/></include>');
    const res = await deploy(gwClash.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('FILE_NOT_OURS');
    expect(readFileSync(fileOf(gwClash.name), 'utf8')).toBe('<include><gateway name="theirs"/></include>');
    const row = await gwRow(gwClash.id);
    expect(row.deploy_state).toBe('refused');
    expect(row.deploy_message).toMatch(/not written by FS-ENRS/);
    rmSync(fileOf(gwClash.name));
  });

  it('a deploy whose FreeSWITCH reload fails is recorded as failed, with the reason', async () => {
    eslCommand.mockImplementation(async (cmd) => {
      if (cmd === 'reloadxml') throw new Error('ESL not connected');
      return sofia.command(cmd);
    });
    let res;
    try { res = await deploy(gw.id); } finally { eslCommand.mockImplementation((cmd) => sofia.command(cmd)); }
    expect(res.status).toBe(422);
    expect(res.body.status).toBe('failed');
    const row = await gwRow(gw.id);
    expect(row.deploy_state).toBe('failed');
    expect(row.deploy_message).toBe('ESL not connected');
  });

  it('adopting again is recorded as a re-adoption', async () => {
    expect((await request(server).post('/api/v1/freeswitch-server/adopt').set(auth(tok.super)).send({ confirm: true })).status).toBe(200);
    expect(await audits('fs_server_readopted')).toHaveLength(1);
  });

  it('an unreadable SIP profile folder adopts nothing', async () => {
    const moved = `${profiles}-away`;
    const { renameSync } = await import('fs');
    renameSync(profiles, moved);
    try {
      const res = await request(server).post('/api/v1/freeswitch-server/adopt').set(auth(tok.super)).send({ confirm: true });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVENTORY_UNREADABLE');
      expect(await audits('fs_server_readopted')).toHaveLength(1);
    } finally { renameSync(moved, profiles); }
  });
});

describe('SRV-6: shared server (model A) needs the owner\'s approval per profile', () => {
  let grantId;
  it('switching to model A stops deploys until the profile is approved', async () => {
    expect((await request(server).put('/api/v1/freeswitch-server').set(auth(tok.super)).send({ name: 'lab-fs', deployment_model: 'A' })).status).toBe(200);
    const res = await deploy(gw.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROFILE_NOT_APPROVED');
    expect(res.body.error).toMatch(/"external"/);
    expect((await gwRow(gw.id)).deploy_state).toBe('refused');
  });

  it('an approval needs who and when; with it the deploy works', async () => {
    expect((await request(server).post('/api/v1/freeswitch-server/grants').set(auth(tok.super))
      .send({ sip_profile: 'external', approved_by: '' , approved_on: '2026-12-24' })).status).toBe(400);
    expect((await request(server).post('/api/v1/freeswitch-server/grants').set(auth(tok.super))
      .send({ sip_profile: '..', approved_by: 'Owner', approved_on: '2026-12-24' })).status).toBe(400);
    for (const approved_on of ['2026-02-30', '2026-13-01', '24-12-2026']) {
      const bad = await request(server).post('/api/v1/freeswitch-server/grants').set(auth(tok.super))
        .send({ sip_profile: 'external', approved_by: 'Owner', approved_on });
      expect(bad.status, approved_on).toBe(400);
    }
    const g = await request(server).post('/api/v1/freeswitch-server/grants').set(auth(tok.super))
      .send({ sip_profile: 'external', approved_by: 'Telecom owner', approved_on: '2026-12-24', reference: 'CHG-1' });
    expect(g.status).toBe(201);
    grantId = g.body.grants.find(x => x.sip_profile === 'external').id;
    expect((await deploy(gw.id)).status).toBe(200);
    // the same profile twice is a conflict
    expect((await request(server).post('/api/v1/freeswitch-server/grants').set(auth(tok.super))
      .send({ sip_profile: 'external', approved_by: 'X', approved_on: '2026-12-24' })).status).toBe(409);
  });

  it('revoking the approval stops deploys again; the approval is kept as history', async () => {
    expect((await request(server).delete(`/api/v1/freeswitch-server/grants/${grantId}`).set(auth(tok.super))).status).toBe(200);
    expect((await request(server).delete(`/api/v1/freeswitch-server/grants/${grantId}`).set(auth(tok.super))).status).toBe(404);
    expect((await deploy(gw.id)).body.code).toBe('PROFILE_NOT_APPROVED');
    const { rows: [g] } = await query(`SELECT revoked_at, revoked_by FROM gateway_ownership_grants WHERE id = $1`, [grantId]);
    expect(g.revoked_at).toBeTruthy();
  });
});

describe('SRV-8: withdrawing an approval while a deploy waits stops that deploy', () => {
  it('the deploy waits on the server lock, sees the withdrawal and writes no file', async () => {
    const g = await request(server).post('/api/v1/freeswitch-server/grants').set(auth(tok.super))
      .send({ sip_profile: 'external', approved_by: 'Telecom owner', approved_on: '2026-12-24' });
    expect(g.status).toBe(201);
    const grantId = g.body.grants.find(x => x.sip_profile === 'external').id;
    const gwRace = await makeGateway(`srv_race_${TS}`);

    const other = await pool.connect();   // a Super Admin withdrawing the approval, holding the server lock
    let pending = null;
    try {
      await other.query('BEGIN');
      await other.query(`SELECT pg_advisory_xact_lock(hashtext('freeswitch_servers'))`);
      await other.query(`UPDATE gateway_ownership_grants SET revoked_at = now() WHERE id = $1`, [grantId]);

      pending = deploy(gwRace.id).then(r => r);
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        const { rows: [w] } = await query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`);
        waiting = w.n > 0;
        if (!waiting) await new Promise(r => setTimeout(r, 50));
      }
      expect(waiting, 'deploy should wait on the server lock').toBe(true);
      await other.query('COMMIT');

      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('PROFILE_NOT_APPROVED');
      expect(existsSync(fileOf(gwRace.name))).toBe(false);
    } finally {
      await other.query('ROLLBACK').catch(() => {});
      other.release();
      if (pending) await pending.catch(() => {});
    }
  });
});

describe('SRV-7: one server only; every change is audited', () => {
  it('a second server row is refused by the database', async () => {
    await expect(query(`INSERT INTO freeswitch_servers (name, deployment_model) VALUES ('second','B')`)).rejects.toThrow();
  });
  it('a deleted server row counts as no server: deploys are refused again', async () => {
    await query(`UPDATE freeswitch_servers SET deleted_at = now() WHERE deleted_at IS NULL`);
    const res = await deploy(gw.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SERVER_NOT_READY');
    expect((await request(server).get('/api/v1/freeswitch-server').set(auth(tok.super))).body.server).toBeNull();
  });
  it('audit rows exist for record, change, grant and revoke', async () => {
    for (const a of ['fs_server_recorded', 'fs_server_changed', 'fs_grant_recorded', 'fs_grant_revoked']) {
      expect((await audits(a)).length, a).toBeGreaterThan(0);
    }
    const [chg] = await audits('fs_server_changed');
    expect(chg.details).toMatchObject({ from: { deployment_model: 'B' }, to: { deployment_model: 'A' } });
  });
});
