/**
 * Migration 055 (0-G1, owner decision 5) — one gateway name per FreeSWITCH server across tenants.
 * Design: FS-ENGINEERING/feature-briefs/GLOBAL_GATEWAY_NAME_UNIQUENESS.md §14 (tests T1–T12, T14–T19).
 *
 *  GN-1  another tenant's active name is refused with GATEWAY_NAME_TAKEN, case-insensitive, nothing disclosed (T1–T3)
 *  GN-2  deleted gateways: own names can be re-created; another tenant's deleted DEPLOYED name stays held
 *        until D-2 releases it; deleted never-deployed names are free (T8–T10)
 *  GN-3  concurrency — the database decides, not the pre-check (T4–T7): parallel creates, delete vs create,
 *        rolled-back create, and the race path through the API mapped to the friendly 409 (T19)
 *  GN-4  NULL tenant cannot hold a name (T12)
 *  GN-5  tenant governance unchanged: SUPER_ADMIN with a target tenant, All Tenants, tenant from the token,
 *        roles, rename refused (T14–T16)
 *  GN-6  only the three name constraints map to GATEWAY_NAME_TAKEN (T17/T19)
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';

const scratch = mkdtempSync(path.join(tmpdir(), 'gateway-name-unique-'));
process.env.FS_CONF_DIR      = path.join(scratch, 'conf').replace(/\\/g, '/');
process.env.FS_DIALPLAN_DIR  = path.join(scratch, 'dialplan').replace(/\\/g, '/');
process.env.FS_SCRIPT_DIR    = path.join(scratch, 'scripts').replace(/\\/g, '/');
process.env.FS_SOUND_DIR     = path.join(scratch, 'sounds').replace(/\\/g, '/');
process.env.FS_RECORDING_DIR = path.join(scratch, 'recordings').replace(/\\/g, '/');

// Creating a gateway writes no FreeSWITCH file; the deploy service is not used here.
vi.mock('../../services/gatewayDeployment.js', () => ({ deployGateway: vi.fn(async () => ({ status: 'success' })) }));

const { default: request } = await import('supertest');
const { default: bcrypt }  = await import('bcryptjs');
const { default: server }  = await import('../../../server.js');
const { query, pool }      = await import('../../db/pool.js');
const { isNameConflict }   = await import('../../controllers/gatewayController.js');

const TS = Date.now();
const N = (tag) => `gn_${tag}_${TS}`;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const userIds = [];
let tenantA, tenantB;
const tok = {};
const TAKEN = { error: 'This gateway name is already used on this FreeSWITCH server. Choose another name.', code: 'GATEWAY_NAME_TAKEN' };

async function makeUser(tag, role, tenantId) {
  const email = `gn-${tag}-${TS}@test.local`;
  const hash = await bcrypt.hash('Test1234!', 4);
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
     VALUES ($1,$2,$3,$4,true,'Gateway Name Test') RETURNING id`, [email, hash, role, tenantId]);
  userIds.push(u.id);
  return (await request(server).post('/api/v1/auth/login').send({ email, password: 'Test1234!' })).body.token;
}
const create = (t, name, extra = {}) =>
  request(server).post('/api/v1/gateways').set(auth(t)).send({ name, host: '10.0.0.5', ...extra });
const remove = (t, id) => request(server).delete(`/api/v1/gateways/${id}`).set(auth(t));
const markDeployed = (id) => query(`UPDATE sip_gateways SET last_deployed_at = now() WHERE id = $1`, [id]);
const release = (id) => query(`UPDATE sip_gateways SET runtime_released_at = now() WHERE id = $1`, [id]);   // what D-2 will do
const rawInsert = (q, tenantId, name) =>
  q(`INSERT INTO sip_gateways (tenant_id, name, host) VALUES ($1,$2,'10.0.0.5') RETURNING id`, [tenantId, name]);
const pgCode = async (p) => { try { await p; return null; } catch (e) { return e.code; } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// QA review: prove the second statement really waits on the uncommitted row (not just "slept and hoped").
async function waitUntilBlocked(name) {
  for (let i = 0; i < 100; i++) {
    const { rows: [r] } = await query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'
          AND query ILIKE '%INSERT INTO sip_gateways%' AND pid <> pg_backend_pid()`);
    if (r.n > 0) return true;
    await sleep(50);
  }
  throw new Error(`no statement waited on the uncommitted row for ${name}`);
}

beforeAll(async () => {
  const mkTenant = async (tag) => (await query(
    `INSERT INTO tenants (name, code, is_active) VALUES ($1,$2,true) RETURNING id`,
    [`GN-${tag}-${TS}`, `gn-${tag}-${TS}`])).rows[0].id;
  tenantA = await mkTenant('a');
  tenantB = await mkTenant('b');
  tok.super      = await makeUser('super', 'SUPER_ADMIN', null);
  tok.adminA     = await makeUser('admin-a', 'ADMIN', tenantA);
  tok.adminB     = await makeUser('admin-b', 'ADMIN', tenantB);
  tok.supervisor = await makeUser('supervisor-a', 'SUPERVISOR', tenantA);
  tok.operator   = await makeUser('operator-a', 'OPERATOR', tenantA);
  tok.viewer     = await makeUser('viewer-a', 'VIEWER', tenantA);
});

afterAll(async () => {
  await query(`DELETE FROM sip_gateways WHERE tenant_id = ANY($1) OR name LIKE $2`, [[tenantA, tenantB], `gn\\_%\\_${TS}`]);
  await query(`DELETE FROM users WHERE id = ANY($1)`, [userIds]);
  await query(`DELETE FROM tenants WHERE id = ANY($1)`, [[tenantA, tenantB]]);
  rmSync(scratch, { recursive: true, force: true });
});

describe('GN-1: another tenant\'s active name is refused (T1–T3)', () => {
  it('same name in tenant B → 409 GATEWAY_NAME_TAKEN; the answer names no tenant, id or detail', async () => {
    const a = await create(tok.adminA, N('t1'));
    expect(a.status).toBe(201);
    const b = await create(tok.adminB, N('t1'));
    expect(b.status).toBe(409);
    expect(b.body).toEqual(TAKEN);                                   // exactly these two keys
    expect(JSON.stringify(b.body)).not.toMatch(/tenant|detail|GN-a|\d{3,}/i);
    const { rows } = await query(`SELECT tenant_id FROM sip_gateways WHERE name = $1`, [N('t1')]);
    expect(rows).toEqual([{ tenant_id: tenantA }]);                  // nothing written for B
  });

  it('different names in two tenants are both created (T2)', async () => {
    expect((await create(tok.adminA, N('t2a'))).status).toBe(201);
    expect((await create(tok.adminB, N('t2b'))).status).toBe(201);
  });

  it('upper / lower case count as the same name, in another tenant and in the same tenant (T3, T11)', async () => {
    expect((await create(tok.adminA, `Gn_T3_${TS}`)).status).toBe(201);
    expect((await create(tok.adminB, `GN_T3_${TS}`)).body).toEqual(TAKEN);
    expect((await create(tok.adminA, `gn_t3_${TS}`)).body).toEqual(TAKEN);
    const { rows: [r] } = await query(`SELECT name, name_key FROM sip_gateways WHERE name = $1`, [`Gn_T3_${TS}`]);
    expect(r).toEqual({ name: `Gn_T3_${TS}`, name_key: `gn_t3_${TS}` });   // spelling kept, key normalised
  });
});

describe('GN-2: deleted gateways (T8–T10)', () => {
  it('A deletes a deployed gateway: A may add the name again, B may not until D-2 releases it', async () => {
    const first = await create(tok.adminA, N('t8'));
    await markDeployed(first.body.id);
    const del = await remove(tok.adminA, first.body.id);
    expect(del.status).toBe(200);                                            // D-2: 200 with the removal result
    expect(del.body).toMatchObject({ deleted: true, runtime: 'waiting' });   // no server recorded here: nothing removed

    expect((await create(tok.adminB, N('t8'))).body).toEqual(TAKEN);        // file may still run on FreeSWITCH
    const again = await create(tok.adminA, N('t8'));                         // same tenant re-creates (T8)
    expect(again.status).toBe(201);
    expect((await create(tok.adminB, N('t8'))).body).toEqual(TAKEN);        // now also held by the active row

    expect((await remove(tok.adminA, again.body.id)).body).toMatchObject({ deleted: true, runtime: null });   // never deployed: no FreeSWITCH call
    expect((await create(tok.adminB, N('t8'))).body).toEqual(TAKEN);        // the first row still holds it
    await release(first.body.id);                                            // D-2: file gone (T9)
    expect((await create(tok.adminB, N('t8'))).status).toBe(201);
  });

  it('a deleted gateway that was never deployed frees its name at once (T10)', async () => {
    const g = await create(tok.adminA, N('t10'));
    expect((await remove(tok.adminA, g.body.id)).status).toBe(200);
    expect((await create(tok.adminB, N('t10'))).status).toBe(201);
  });
});

describe('GN-3: concurrency — the database decides (T4–T7, T19)', () => {
  it('parallel creates of one name by two tenants: exactly one 201, one 409 (T4)', async () => {
    for (let i = 0; i < 5; i++) {
      const name = N(`t4_${i}`);
      const res = await Promise.all([create(tok.adminA, name), create(tok.adminB, name)]);
      expect(res.map(r => r.status).sort()).toEqual([201, 409]);
      expect(res.find(r => r.status === 409).body).toEqual(TAKEN);
      expect((await query(`SELECT count(*)::int AS n FROM sip_gateways WHERE name_key = $1`, [name])).rows[0].n).toBe(1);
    }
  });

  it('race through the API: the pre-check passes, the database refuses, the answer is the same friendly 409 (T19)', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await rawInsert(holder.query.bind(holder), tenantA, N('t19'));      // not committed: invisible to the pre-check
      const pending = create(tok.adminB, N('t19')).then(r => r);                        // waits on the index / constraint
      await waitUntilBlocked('race');
      await holder.query('COMMIT');
      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body).toEqual(TAKEN);
    } finally { await holder.query('ROLLBACK').catch(() => {}); holder.release(); }
  });

  it('A deletes a deployed gateway while B creates the name: B is refused in either order (T5)', async () => {
    const g = await create(tok.adminA, N('t5'));
    await markDeployed(g.body.id);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`UPDATE sip_gateways SET deleted_at = now(), is_active = false WHERE id = $1`, [g.body.id]);
      const b1 = rawInsert(query, tenantB, N('t5'));                       // database level: waits for A
      await waitUntilBlocked('race');
      await holder.query('COMMIT');
      expect(await pgCode(b1)).toBe('23P01');
    } finally { await holder.query('ROLLBACK').catch(() => {}); holder.release(); }
    expect((await create(tok.adminB, N('t5'))).body).toEqual(TAKEN);
  });

  it('A deletes a never-deployed gateway while B creates the name: B waits, then succeeds (T6)', async () => {
    const g = await create(tok.adminA, N('t6'));
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`UPDATE sip_gateways SET deleted_at = now(), is_active = false WHERE id = $1`, [g.body.id]);
      const b = rawInsert(query, tenantB, N('t6'));
      await waitUntilBlocked('race');
      await holder.query('COMMIT');
      expect(await pgCode(b)).toBeNull();
    } finally { await holder.query('ROLLBACK').catch(() => {}); holder.release(); }
  });

  it('a create that is rolled back does not block another tenant (T7)', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await rawInsert(holder.query.bind(holder), tenantA, N('t7'));
      const pending = create(tok.adminB, N('t7')).then(r => r);
      await waitUntilBlocked('race');
      await holder.query('ROLLBACK');
      expect((await pending).status).toBe(201);
    } finally { holder.release(); }
  });
});

describe('GN-4: a gateway without a tenant cannot hold a name (T12)', () => {
  it('active or deleted-but-deployed NULL-tenant rows are refused; a deleted never-deployed one is allowed', async () => {
    expect(await pgCode(rawInsert(query, null, N('t12a')))).toBe('23514');
    expect(await pgCode(query(
      `INSERT INTO sip_gateways (tenant_id, name, host, deleted_at, last_deployed_at) VALUES (NULL,$1,'10.0.0.5',now(),now())`, [N('t12b')]))).toBe('23514');
    const { rows: [r] } = await query(
      `INSERT INTO sip_gateways (tenant_id, name, host, deleted_at) VALUES (NULL,$1,'10.0.0.5',now()) RETURNING id`, [N('t12c')]);
    expect(await pgCode(query(`UPDATE sip_gateways SET last_deployed_at = now() WHERE id = $1`, [r.id]))).toBe('23514');
  });
});

describe('GN-5: tenant governance unchanged (T14–T16)', () => {
  it('SUPER_ADMIN with a target tenant gets the same rule; without one ("All Tenants") 400 as before (T14)', async () => {
    expect((await create(tok.super, N('t14'), { tenant_id: tenantA })).status).toBe(201);
    expect((await create(tok.super, N('t14'), { tenant_id: tenantB })).body).toEqual(TAKEN);
    expect((await create(tok.super, N('t14_x'))).status).toBe(400);
  });

  it('a tenant ADMIN cannot create for another tenant through the body; other roles cannot create (T15)', async () => {
    const r = await create(tok.adminB, N('t15'), { tenant_id: tenantA });
    expect(r.status).toBe(201);
    expect(r.body.tenant_id).toBe(tenantB);
    for (const role of ['supervisor', 'operator', 'viewer']) {
      expect((await create(tok[role], N(`t15_${role}`))).status).toBe(403);
    }
  });

  it('the name still cannot be changed, also not in case only (T16)', async () => {
    const g = await create(tok.adminA, N('t16'));
    const r = await request(server).put(`/api/v1/gateways/${g.body.id}`).set(auth(tok.adminA)).send({ name: N('T16').toUpperCase() });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('GATEWAY_NAME_IMMUTABLE');
  });
});

describe('GN-6: only the name constraints map to GATEWAY_NAME_TAKEN (T17)', () => {
  it('recognises the three name constraints and nothing else', () => {
    expect(isNameConflict({ code: '23505', constraint: 'sip_gateways_runtime_name_unique' })).toBe(true);
    expect(isNameConflict({ code: '23P01', constraint: 'sip_gateways_runtime_name_owner' })).toBe(true);
    expect(isNameConflict({ code: '23505', constraint: 'sip_gateways_active_name_unique' })).toBe(true);
    expect(isNameConflict({ code: '23505', constraint: 'some_other_unique' })).toBe(false);
    expect(isNameConflict({ code: '23514', constraint: 'sip_gateways_holding_needs_tenant' })).toBe(false);
    expect(isNameConflict(undefined)).toBe(false);
  });
});

describe('GN-7: delete while a deploy runs (review fix M2)', () => {
  it('is refused with GATEWAY_DEPLOY_RUNNING and deletes nothing; afterwards the delete works', async () => {
    const g = await create(tok.adminA, N('m2'));
    const deployer = await pool.connect();              // stands in for a running deploy: it holds the name lock
    try {
      await deployer.query(`SELECT pg_advisory_lock(hashtext('fs-enrs:gateway-deploy'), hashtext(lower($1)))`, [N('m2')]);
      const t0 = Date.now();
      const r = await remove(tok.adminA, g.body.id);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('GATEWAY_DEPLOY_RUNNING');
      expect(Date.now() - t0).toBeLessThan(5000);         // a try-lock: answered at once, never waits
      expect((await query(`SELECT deleted_at FROM sip_gateways WHERE id = $1`, [g.body.id])).rows[0].deleted_at).toBeNull();
    } finally {
      await deployer.query(`SELECT pg_advisory_unlock_all()`).catch(() => {});
      deployer.release();
    }
    expect((await remove(tok.adminA, g.body.id)).status).toBe(200);
  });

  it('another tenant\'s gateway id stays 404 (tenant scope unchanged)', async () => {
    const g = await create(tok.adminA, N('m2b'));
    expect((await remove(tok.adminB, g.body.id)).status).toBe(404);
  });
});
