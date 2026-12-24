/**
 * Migration 054 (0-G1 work package 2) — schema, constraints, tenant boundary, idempotency.
 * Design: FS-ENGINEERING/feature-briefs/enrs-0g1-migration-054-design.md (approved with M-1, M-2).
 *
 *  M54-1  tables, columns and defaults exist; no server row is created by the migration (M-1)
 *  M54-2  one active FreeSWITCH server; model A/B only; connection mode L only
 *  M54-3  one active grant per server + profile; unsafe profile names refused
 *  M54-4  versions: no password in a snapshot (M-2), tenant always the gateway's tenant,
 *         append-only, file name and checksum formats
 *  M54-5  existing gateway data untouched; old-style INSERT (without new columns) still works
 *  M54-6  re-running the migration changes nothing except the guarded legacy backfill
 *  M54-7  deleting a tenant still cascades through gateways and their versions
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

process.env.NODE_ENV = 'test';

const { query } = await import('../../db/pool.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const SQL_054 = readFileSync(path.join(here, '../../db/migrations/054_gateway_ownership.sql'), 'utf8');

const TS = Date.now();
const SHA = 'a'.repeat(64);
let tenantA, tenantB, tenantGone, userId, gwA, gwB, gwLegacy;
const createdServers = [];

const pgCode = async (fn) => { try { await fn(); return null; } catch (e) { return e.code; } };
const cols = async (table) => new Set((await query(
  `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1`, [table]
)).rows.map(r => r.column_name));

async function makeServer(model = 'B') {
  const { rows: [s] } = await query(
    `INSERT INTO freeswitch_servers (name, deployment_model) VALUES ($1,$2) RETURNING id`, [`fs-${TS}`, model]);
  createdServers.push(s.id);
  return s.id;
}
const insertVersion = (gatewayId, extra = {}) => query(
  `INSERT INTO sip_gateway_versions (gateway_id, tenant_id, version, snapshot, file_name, checksum, outcome)
   VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
  [gatewayId, extra.tenant_id ?? null, extra.version ?? 1, extra.snapshot ?? { host: '10.0.0.5', password_set: true },
   extra.file_name ?? `enrs_gw_${gatewayId}.xml`, extra.checksum ?? SHA, extra.outcome ?? 'deployed']);

beforeAll(async () => {
  const mkTenant = async (tag) => (await query(
    `INSERT INTO tenants (name, code, is_active) VALUES ($1,$2,true) RETURNING id`,
    [`M54-${tag}-${TS}`, `m54-${tag}-${TS}`])).rows[0].id;
  tenantA = await mkTenant('a');
  tenantB = await mkTenant('b');
  tenantGone = await mkTenant('gone');
  ({ rows: [{ id: userId }] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
     VALUES ($1,'x','SUPER_ADMIN',NULL,true,'M54 Test') RETURNING id`, [`m54-${TS}@test.local`]));
  // Old-style inserts: exactly the columns the pre-054 code writes.
  const oldInsert = async (tenantId, name, deployedAt = null) => (await query(
    `INSERT INTO sip_gateways (tenant_id, name, type, host, port, username, password, register,
       caller_id_in_from, sip_domain, is_default_outbound, is_active, last_deployed_at, last_deployment_status)
     VALUES ($1,$2,'generic_sip','10.0.0.5',5060,'u','pw-${TS}',true,false,NULL,false,true,$3,$4) RETURNING id`,
    [tenantId, name, deployedAt, deployedAt ? 'success' : null])).rows[0].id;
  gwA = await oldInsert(tenantA, `m54_a_${TS}`);
  gwB = await oldInsert(tenantB, `m54_b_${TS}`);
  gwLegacy = await oldInsert(tenantA, `m54_legacy_${TS}`, new Date());
});

afterAll(async () => {
  const tenants = [tenantA, tenantB, tenantGone];
  await query(`DELETE FROM sip_gateway_versions WHERE tenant_id = ANY($1)`, [tenants]);
  await query(`DELETE FROM gateway_ownership_grants WHERE recorded_by = $1`, [userId]);
  await query(`DELETE FROM freeswitch_servers WHERE id = ANY($1)`, [createdServers]);
  await query(`DELETE FROM sip_gateways WHERE tenant_id = ANY($1)`, [tenants]);
  await query(`DELETE FROM users WHERE id = $1`, [userId]);
  await query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenants]);
});

describe('M54-1: schema objects and defaults', () => {
  it('new tables and sip_gateways columns exist', async () => {
    const gw = await cols('sip_gateways');
    for (const c of ['sip_profile', 'deploy_state', 'deploy_message', 'deployed_file', 'deployed_checksum', 'config_version']) {
      expect(gw.has(c), c).toBe(true);
    }
    for (const t of ['freeswitch_servers', 'gateway_ownership_grants', 'sip_gateway_versions']) {
      expect((await cols(t)).size, t).toBeGreaterThan(0);
    }
  });

  it('a gateway inserted the old way gets profile external, state never, version 0', async () => {
    const { rows: [g] } = await query(`SELECT * FROM sip_gateways WHERE id = $1`, [gwA]);
    expect(g).toMatchObject({ sip_profile: 'external', deploy_state: 'never', config_version: 0,
      deploy_message: null, deployed_file: null, deployed_checksum: null });
  });

  it('the migration itself creates no FreeSWITCH server row (M-1)', async () => {
    const before = Number((await query(`SELECT COUNT(*) FROM freeswitch_servers`)).rows[0].count);
    await query(SQL_054);
    const after = Number((await query(`SELECT COUNT(*) FROM freeswitch_servers`)).rows[0].count);
    expect(after).toBe(before);
  });
});

describe('M54-2: one FreeSWITCH server, model A/B, mode L', () => {
  it('model C and connection mode X are refused', async () => {
    expect(await pgCode(() => query(`INSERT INTO freeswitch_servers (name, deployment_model) VALUES ('x','C')`))).toBe('23514');
    expect(await pgCode(() => query(
      `INSERT INTO freeswitch_servers (name, deployment_model, connection_mode) VALUES ('x','B','X')`))).toBe('23514');
  });

  it('a second active server is refused; after soft delete a new one is allowed', async () => {
    const existing = (await query(`SELECT id FROM freeswitch_servers WHERE deleted_at IS NULL`)).rows;
    const first = existing[0]?.id ?? await makeServer('A');
    expect(await pgCode(() => makeServer('B'))).toBe('23505');
    if (!createdServers.includes(first)) return;   // only reshuffle a row this test owns
    await query(`UPDATE freeswitch_servers SET deleted_at = now() WHERE id = $1`, [first]);
    const second = await makeServer('B');
    expect(second).toBeGreaterThan(first);
  });
});

describe('M54-3: ownership grants', () => {
  let server;
  beforeAll(async () => {
    server = (await query(`SELECT id FROM freeswitch_servers WHERE deleted_at IS NULL`)).rows[0]?.id ?? await makeServer('A');
  });
  const grant = (profile = 'external') => query(
    `INSERT INTO gateway_ownership_grants (server_id, sip_profile, approved_by, approved_on, recorded_by)
     VALUES ($1,$2,'Customer IT manager','2026-12-24',$3) RETURNING id`, [server, profile, userId]);

  it('one active grant per server and profile; revoke then re-grant works', async () => {
    const { rows: [g] } = await grant(`m54p_${TS}`);
    expect(await pgCode(() => grant(`m54p_${TS}`))).toBe('23505');
    await query(`UPDATE gateway_ownership_grants SET revoked_at = now(), revoked_by = $2 WHERE id = $1`, [g.id, userId]);
    expect((await grant(`m54p_${TS}`)).rows[0].id).toBeGreaterThan(g.id);
  });

  it('path-like or empty profile names and an empty approver are refused', async () => {
    for (const bad of ['../etc', 'a/b', '..', '', 'x'.repeat(65)]) {
      expect(await pgCode(() => grant(bad)), JSON.stringify(bad)).not.toBeNull();
    }
    expect(await pgCode(() => query(
      `INSERT INTO gateway_ownership_grants (server_id, sip_profile, approved_by, approved_on, recorded_by)
       VALUES ($1,'m54blank','   ','2026-12-24',$2)`, [server, userId]))).toBe('23514');
  });

  it('a gateway profile name must be safe too', async () => {
    expect(await pgCode(() => query(`UPDATE sip_gateways SET sip_profile = '../x' WHERE id = $1`, [gwA]))).toBe('23514');
    expect((await query(`SELECT sip_profile FROM sip_gateways WHERE id = $1`, [gwA])).rows[0].sip_profile).toBe('external');
  });
});

describe('M54-4: gateway versions', () => {
  it('a snapshot that carries a password is refused (M-2)', async () => {
    expect(await pgCode(() => insertVersion(gwA, { snapshot: { host: 'h', password: 'secret' } }))).toBe('23514');
  });

  it('tenant_id is filled from the gateway when missing', async () => {
    const { rows: [v] } = await insertVersion(gwA, { version: 1 });
    expect(v.tenant_id).toBe(tenantA);
  });

  it('a tenant_id different from the gateway\'s tenant is refused', async () => {
    expect(await pgCode(() => insertVersion(gwA, { version: 2, tenant_id: tenantB }))).toBe('23514');
    expect(await pgCode(() => insertVersion(gwB, { version: 1, tenant_id: tenantA }))).toBe('23514');
  });

  it('rows are append-only', async () => {
    const { rows: [v] } = await insertVersion(gwB, { version: 1, tenant_id: tenantB });
    expect(await pgCode(() => query(`UPDATE sip_gateway_versions SET tenant_id = $2 WHERE id = $1`, [v.id, tenantA]))).toBe('23514');
    expect(await pgCode(() => query(`UPDATE sip_gateway_versions SET message = 'x' WHERE id = $1`, [v.id]))).toBe('23514');
  });

  it('duplicate version numbers, bad file names, bad checksums and unknown outcomes are refused', async () => {
    expect(await pgCode(() => insertVersion(gwA, { version: 1 }))).toBe('23505');
    expect(await pgCode(() => insertVersion(gwA, { version: 3, file_name: 'avaya_main.xml' }))).toBe('23514');
    expect(await pgCode(() => insertVersion(gwA, { version: 3, file_name: '../enrs_gw_1.xml' }))).toBe('23514');
    expect(await pgCode(() => insertVersion(gwA, { version: 3, checksum: 'Z'.repeat(64) }))).toBe('23514');
    expect(await pgCode(() => insertVersion(gwA, { version: 3, outcome: 'maybe' }))).toBe('23514');
  });
});

describe('M54-5 / M54-6: existing data and re-running the migration', () => {
  it('re-running 054 leaves gateway data identical and only backfills legacy state', async () => {
    // A row that looks like "deployed before 054" (state never + last_deployed_at set).
    await query(`UPDATE sip_gateways SET deploy_state = 'never' WHERE id = $1`, [gwLegacy]);
    const snap = async () => (await query(
      `SELECT id, tenant_id, name, type, host, port, username, password, register, caller_id_in_from,
              sip_domain, is_default_outbound, is_active, last_deployed_at, last_deployment_status,
              sip_profile, config_version, deleted_at
       FROM sip_gateways WHERE id = ANY($1) ORDER BY id`, [[gwA, gwB, gwLegacy]])).rows;
    const before = await snap();
    await query(SQL_054);
    await query(SQL_054);
    expect(await snap()).toEqual(before);
    const states = Object.fromEntries((await query(
      `SELECT id, deploy_state FROM sip_gateways WHERE id = ANY($1)`, [[gwA, gwB, gwLegacy]])).rows.map(r => [r.id, r.deploy_state]));
    expect(states).toEqual({ [gwA]: 'never', [gwB]: 'never', [gwLegacy]: 'legacy' });
    expect(before.find(r => r.id === gwA).password).toBe(`pw-${TS}`);
  });

  it('a gateway already in another state is never touched by the backfill', async () => {
    await query(`UPDATE sip_gateways SET deploy_state = 'deployed' WHERE id = $1`, [gwLegacy]);
    await query(SQL_054);
    expect((await query(`SELECT deploy_state FROM sip_gateways WHERE id = $1`, [gwLegacy])).rows[0].deploy_state).toBe('deployed');
  });
});

describe('M54-4b: deleting a user who deployed a version still works', () => {
  it('deployed_by becomes NULL; the rest of the row is unchanged; other updates stay refused', async () => {
    const { rows: [{ id: u }] } = await query(
      `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
       VALUES ($1,'x','ADMIN',$2,true,'M54 deployer') RETURNING id`, [`m54-deployer-${TS}@test.local`, tenantA]);
    const { rows: [v] } = await query(
      `INSERT INTO sip_gateway_versions (gateway_id, version, snapshot, file_name, checksum, outcome, deployed_by)
       VALUES ($1, 50, '{"host":"h"}', $2, $3, 'deployed', $4) RETURNING *`, [gwA, `enrs_gw_${gwA}.xml`, SHA, u]);
    await query(`DELETE FROM users WHERE id = $1`, [u]);
    const { rows: [after] } = await query(`SELECT * FROM sip_gateway_versions WHERE id = $1`, [v.id]);
    expect(after.deployed_by).toBeNull();
    expect({ ...after, deployed_by: v.deployed_by }).toEqual(v);
    expect(await pgCode(() => query(`UPDATE sip_gateway_versions SET deployed_by = $2 WHERE id = $1`, [v.id, userId]))).toBe('23514');
  });
});

describe('M54-7: tenant deletion still cascades', () => {
  it('deleting a tenant removes its gateways and their version rows', async () => {
    const { rows: [{ id: g }] } = await query(
      `INSERT INTO sip_gateways (tenant_id, name, host) VALUES ($1,$2,'10.0.0.5') RETURNING id`, [tenantGone, `m54_gone_${TS}`]);
    await insertVersion(g, { version: 1 });
    await query(`DELETE FROM tenants WHERE id = $1`, [tenantGone]);
    expect(Number((await query(`SELECT COUNT(*) FROM sip_gateways WHERE id = $1`, [g])).rows[0].count)).toBe(0);
    expect(Number((await query(`SELECT COUNT(*) FROM sip_gateway_versions WHERE gateway_id = $1`, [g])).rows[0].count)).toBe(0);
  });
});
