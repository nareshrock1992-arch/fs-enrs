/**
 * 0-G2 Stage A — encrypted trunk passwords against the real test database (plan §3, §4 row A, §5, §6).
 * The key is generated for this run in a temp folder; no real key or carrier password is used.
 *
 *  PE-1  create with a password: plain + password_enc written in one transaction; the value decrypts only for
 *        this row and tenant; audit "password changed" without the value; the API never returns either
 *  PE-2  update: a new password re-encrypts; a blank password keeps both values; a save without a password
 *        change works without the key
 *  PE-3  no key: create / update WITH a password → 400 GATEWAY_KEY_MISSING, nothing written; other saves work
 *  PE-4  tenant isolation unchanged: an ADMIN of tenant B cannot update A's gateway (404, A unchanged);
 *        SUPER_ADMIN with A selected can, and the value is bound to A
 *  PE-5  start-up reconcile on the real table: fills, is idempotent, repairs after a simulated rollback
 *        (older code changed the plain password); one platform audit record with counts only
 *  PE-6  migration 059 on a scratch schema: column, extended snapshot CHECK, re-run, rollback; live schema migrated
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';

const scratch = mkdtempSync(path.join(tmpdir(), 'gw-pw-int-'));
process.env.FS_CONF_DIR      = path.join(scratch, 'conf').replace(/\\/g, '/');
process.env.FS_DIALPLAN_DIR  = path.join(scratch, 'dialplan').replace(/\\/g, '/');
process.env.FS_SCRIPT_DIR    = path.join(scratch, 'scripts').replace(/\\/g, '/');
process.env.FS_SOUND_DIR     = path.join(scratch, 'sounds').replace(/\\/g, '/');
process.env.FS_RECORDING_DIR = path.join(scratch, 'recordings').replace(/\\/g, '/');
const KEY = path.join(scratch, 'gateway.key');
writeFileSync(KEY, randomBytes(32).toString('hex'), { mode: 0o400 });
process.env.GATEWAY_KEY_FILE = KEY;

const { default: request } = await import('supertest');
const { default: bcrypt }  = await import('bcryptjs');
const { default: server }  = await import('../../../server.js');
const { query, pool }      = await import('../../db/pool.js');
const { config }           = await import('../../config/index.js');
const { resetSecretBoxCache, decryptSecret } = await import('../../services/secretBox.js');
const { reconcileGatewayPasswords } = await import('../../services/gatewayPasswordReconcile.js');

const TS = Date.now();
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const userIds = [];
const tok = {};
let tenantA, tenantB;
const label = 'sip_gateways.password:v1';
const gwRow = async (id) => (await query(`SELECT * FROM sip_gateways WHERE id = $1`, [id])).rows[0];
const decrypt = (row, over = {}) => decryptSecret(row.password_enc, { label, rowId: row.id, tenantId: row.tenant_id, ...over }).plain;
const withoutKey = async (fn) => {
  config.gatewaySecrets.keyFile = ''; resetSecretBoxCache();
  try { return await fn(); } finally { config.gatewaySecrets.keyFile = KEY; resetSecretBoxCache(); }
};

async function makeUser(tag, role, tenantId) {
  const email = `gwpw-${tag}-${TS}@test.local`;
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
     VALUES ($1,$2,$3,$4,true,'Gateway Password Test') RETURNING id`,
    [email, await bcrypt.hash('Test1234!', 4), role, tenantId]);
  userIds.push(u.id);
  return (await request(server).post('/api/v1/auth/login').send({ email, password: 'Test1234!' })).body.token;
}

beforeAll(async () => {
  const mkTenant = async (tag) => (await query(
    `INSERT INTO tenants (name, code, is_active) VALUES ($1,$2,true) RETURNING id`,
    [`GWPW-${tag}-${TS}`, `gwpw-${tag}-${TS}`])).rows[0].id;
  tenantA = await mkTenant('a');
  tenantB = await mkTenant('b');
  tok.super  = await makeUser('super', 'SUPER_ADMIN', null);
  tok.adminA = await makeUser('admin-a', 'ADMIN', tenantA);
  tok.adminB = await makeUser('admin-b', 'ADMIN', tenantB);
});

afterAll(async () => {
  const tenants = [tenantA, tenantB];
  await query(`DELETE FROM audit_logs WHERE tenant_id = ANY($1)`, [tenants]).catch(() => {});
  await query(`DELETE FROM sip_gateways WHERE tenant_id = ANY($1)`, [tenants]);
  await query(`DELETE FROM users WHERE id = ANY($1)`, [userIds]);
  await query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenants]);
  delete process.env.GATEWAY_KEY_FILE;
  rmSync(scratch, { recursive: true, force: true });
});

describe('PE-1 create with a password', () => {
  it('writes plain + password_enc, bound to this row and tenant; audit without the value; nothing returned', async () => {
    const pw = `pw-create-${TS}`;
    const c = await request(server).post('/api/v1/gateways').set(auth(tok.adminA))
      .send({ name: `pe1_${TS}`, host: '192.0.2.10', register: false, password: pw });
    expect(c.status).toBe(201);
    expect(JSON.stringify(c.body)).not.toContain(pw);
    expect(c.body).not.toHaveProperty('password_enc');
    expect(c.body.password_set).toBe(true);
    const row = await gwRow(c.body.id);
    expect(row.password).toBe(pw);                                         // Stage A keeps the plain column
    expect(row.password_enc).toMatch(/^v1:[0-9a-f]{8}:/);
    expect(row.password_enc).not.toContain(pw);
    expect(decrypt(row)).toBe(pw);
    expect(() => decrypt(row, { tenantId: tenantB })).toThrow(expect.objectContaining({ code: 'GATEWAY_SECRET_UNREADABLE' }));
    expect(() => decrypt(row, { rowId: row.id + 1 })).toThrow(expect.objectContaining({ code: 'GATEWAY_SECRET_UNREADABLE' }));
    const { rows: audit } = await query(
      `SELECT action, details, tenant_id FROM audit_logs WHERE entity_type = 'sip_gateway' AND entity_id = $1`, [String(row.id)]);
    expect(audit).toEqual([expect.objectContaining({ action: 'gateway.password_changed', tenant_id: tenantA })]);
    expect(JSON.stringify(audit)).not.toContain(pw);
    expect(JSON.stringify(audit)).not.toContain(row.password_enc);

    const l = await request(server).get('/api/v1/gateways').set(auth(tok.adminA));
    expect(JSON.stringify(l.body)).not.toContain('v1:');
  });

  it('create without a password writes no password_enc and no audit record', async () => {
    const c = await request(server).post('/api/v1/gateways').set(auth(tok.adminA)).send({ name: `pe1n_${TS}`, host: '192.0.2.11' });
    expect(c.status).toBe(201);
    expect((await gwRow(c.body.id)).password_enc).toBeNull();
    const { rows } = await query(`SELECT 1 FROM audit_logs WHERE entity_type = 'sip_gateway' AND entity_id = $1`, [String(c.body.id)]);
    expect(rows).toEqual([]);
  });
});

describe('PE-2 / PE-3 update, and saves without the key', () => {
  let id;
  beforeAll(async () => {
    id = (await request(server).post('/api/v1/gateways').set(auth(tok.adminA))
      .send({ name: `pe2_${TS}`, host: '192.0.2.20', register: false, password: `pw-a-${TS}` })).body.id;
  });

  it('a new password re-encrypts; a blank one keeps both values', async () => {
    const before = await gwRow(id);
    const u = await request(server).put(`/api/v1/gateways/${id}`).set(auth(tok.adminA)).send({ password: `pw-b-${TS}` });
    expect(u.status).toBe(200);
    const after = await gwRow(id);
    expect(after.password).toBe(`pw-b-${TS}`);
    expect(after.password_enc).not.toBe(before.password_enc);
    expect(decrypt(after)).toBe(`pw-b-${TS}`);
    const audits = async () => (await query(
      `SELECT count(*)::int AS n FROM audit_logs WHERE action = 'gateway.password_changed' AND entity_id = $1`, [String(id)])).rows[0].n;
    const n = await audits();
    const same = await request(server).put(`/api/v1/gateways/${id}`).set(auth(tok.adminA)).send({ password: `pw-b-${TS}` });
    expect(same.status).toBe(200);
    expect(await audits()).toBe(n);                          // the same password again: no "changed" record
    const afterSame = await gwRow(id);
    const keep = await request(server).put(`/api/v1/gateways/${id}`).set(auth(tok.adminA)).send({ password: '', host: '192.0.2.21' });
    expect(keep.status).toBe(200);
    const kept = await gwRow(id);
    expect([kept.password, kept.password_enc, kept.host]).toEqual([afterSame.password, afterSame.password_enc, '192.0.2.21']);
  });

  it('no key: a new password is refused with the plain message and nothing is written', async () => {
    const before = await gwRow(id);
    const u = await withoutKey(() => request(server).put(`/api/v1/gateways/${id}`).set(auth(tok.adminA))
      .send({ password: `pw-c-${TS}`, host: '192.0.2.99' }));
    expect(u.status).toBe(400);
    expect(u.body).toEqual({ code: 'GATEWAY_KEY_MISSING',
      error: 'Trunk passwords cannot be saved: the encryption key is missing. Gateways already loaded keep working.' });
    const after = await gwRow(id);
    expect([after.password, after.password_enc, after.host]).toEqual([before.password, before.password_enc, before.host]);

    const c = await withoutKey(() => request(server).post('/api/v1/gateways').set(auth(tok.adminA))
      .send({ name: `pe3_${TS}`, host: '192.0.2.30', password: `pw-d-${TS}` }));
    expect(c.status).toBe(400);
    expect(c.body.code).toBe('GATEWAY_KEY_MISSING');
    expect((await query(`SELECT 1 FROM sip_gateways WHERE name = $1`, [`pe3_${TS}`])).rows).toEqual([]);
  });

  it('no key: saves without a password change still work (edit form sends password "")', async () => {
    const u = await withoutKey(() => request(server).put(`/api/v1/gateways/${id}`).set(auth(tok.adminA))
      .send({ host: '192.0.2.22', password: '' }));
    expect(u.status).toBe(200);
    expect((await gwRow(id)).host).toBe('192.0.2.22');
    const c = await withoutKey(() => request(server).post('/api/v1/gateways').set(auth(tok.adminA))
      .send({ name: `pe3n_${TS}`, host: '192.0.2.31' }));
    expect(c.status).toBe(201);
  });
});

describe('PE-4 tenant isolation (existing behaviour) and SUPER_ADMIN', () => {
  let id;
  beforeAll(async () => {
    id = (await request(server).post('/api/v1/gateways').set(auth(tok.adminA))
      .send({ name: `pe4_${TS}`, host: '192.0.2.40', register: false, password: `pw-e-${TS}` })).body.id;
  });

  it('an ADMIN of tenant B cannot change the password of tenant A\'s gateway', async () => {
    const before = await gwRow(id);
    const u = await request(server).put(`/api/v1/gateways/${id}`).set(auth(tok.adminB)).send({ password: 'taken-over' });
    expect(u.status).toBe(404);
    const after = await gwRow(id);
    expect([after.password, after.password_enc]).toEqual([before.password, before.password_enc]);
  });

  it('SUPER_ADMIN with tenant A selected can; the value is bound to tenant A', async () => {
    const u = await request(server).put(`/api/v1/gateways/${id}?tenant_id=${tenantA}`).set(auth(tok.super)).send({ password: `pw-f-${TS}` });
    expect(u.status).toBe(200);
    const row = await gwRow(id);
    expect(row.tenant_id).toBe(tenantA);
    expect(decrypt(row)).toBe(`pw-f-${TS}`);
  });
});

describe('PE-5 start-up reconcile on the real table (AC1, AC7)', () => {
  it('fills a row saved by older code, repairs after a simulated rollback, is idempotent', async () => {
    // Older code (no password_enc) saved this gateway.
    const { rows: [{ id }] } = await query(
      `INSERT INTO sip_gateways (tenant_id, name, host, password, register, is_active) VALUES ($1,$2,'192.0.2.50',$3,false,true) RETURNING id`,
      [tenantA, `pe5_${TS}`, `pw-old-code-${TS}`]);
    const r1 = await reconcileGatewayPasswords();
    expect(r1.skipped).toBe(false);
    expect(r1.counts.failed).toBe(0);
    expect(decrypt(await gwRow(id))).toBe(`pw-old-code-${TS}`);
    // Rollback to older code, which changes only the plain column; then back to this version.
    await query(`UPDATE sip_gateways SET password = $2 WHERE id = $1`, [id, `pw-after-rollback-${TS}`]);
    const r2 = await reconcileGatewayPasswords();
    expect(r2.counts.repaired).toBeGreaterThanOrEqual(1);
    expect(decrypt(await gwRow(id))).toBe(`pw-after-rollback-${TS}`);
    const enc = (await gwRow(id)).password_enc;
    const r3 = await reconcileGatewayPasswords();
    expect(r3.counts).toMatchObject({ encrypted: 0, repaired: 0, rekeyed: 0, failed: 0 });
    expect((await gwRow(id)).password_enc).toBe(enc);

    const { rows: audits } = await query(
      `SELECT details, tenant_id FROM audit_logs WHERE action = 'gateway.password_reconcile' ORDER BY id DESC LIMIT 2`);
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(audits[0].tenant_id).toBeNull();                                 // platform record
    expect(JSON.stringify(audits)).not.toContain('pw-');
  });

  it('without the key: skipped with a code, nothing changed', async () => {
    const r = await withoutKey(() => reconcileGatewayPasswords());
    expect(r).toMatchObject({ skipped: true, code: 'GATEWAY_KEY_MISSING' });
  });
});

describe('PE-6 migration 059', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const SQL = readFileSync(path.join(here, '../../db/migrations/059_gateway_password_enc.sql'), 'utf8');
  // The statements under "-- Rollback" in the file header, up to the first line that is not a comment.
  const header = SQL.replace(/\r\n/g, '\n').split('\n');
  const from = header.findIndex(l => /^-- Rollback/.test(l)) + 1;
  const to = header.findIndex((l, i) => i >= from && !l.startsWith('--'));
  const ROLLBACK = header.slice(from, to).map(l => l.replace(/^--\s?/, '')).join('\n');
  const SCHEMA = `m59_${TS}`;
  let c;
  const q = (sql, params) => c.query(sql, params);
  const pgCode = async (fn) => { try { await fn(); return null; } catch (e) { return e.code; } };
  const cols = async () => (await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'sip_gateways'`, [SCHEMA])).rows.map(r => r.column_name).sort();
  const checks = async () => (await q(
    `SELECT c.conname, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $1 AND t.relname = 'sip_gateway_versions' AND c.contype = 'c'
      ORDER BY 1`, [SCHEMA])).rows;
  const version = (snapshot, v) => q(
    `INSERT INTO sip_gateway_versions (gateway_id, version, snapshot) VALUES (1, $2, $1::jsonb)`, [JSON.stringify(snapshot), v]);

  beforeAll(async () => {
    c = await pool.connect();
    await c.query(`CREATE SCHEMA ${SCHEMA}`);
    await c.query(`SET search_path = ${SCHEMA}`);
    // Pre-059 shape of what 059 touches (054 declared the snapshot CHECK inline, as here).
    await q(`CREATE TABLE ${SCHEMA}.sip_gateways (id SERIAL PRIMARY KEY, tenant_id INT, name VARCHAR(64), password VARCHAR(255))`);
    await q(`CREATE TABLE ${SCHEMA}.sip_gateway_versions (id BIGSERIAL PRIMARY KEY, gateway_id INT NOT NULL, version INT NOT NULL CHECK (version >= 1),
               snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object' AND NOT (snapshot ? 'password')))`);
    await q(`INSERT INTO ${SCHEMA}.sip_gateways (tenant_id, name, password) VALUES (1, 'kept', 'pw-kept')`);
  });
  afterAll(async () => {
    await c.query('RESET search_path').catch(() => {});
    await c.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {});
    c.release();
  });

  it('adds password_enc, keeps the data, and the snapshot CHECK refuses password and password_enc', async () => {
    const before = await checks();
    expect(before.map(x => x.conname)).toEqual(['sip_gateway_versions_snapshot_check', 'sip_gateway_versions_version_check']);
    await q(SQL);
    expect(await cols()).toEqual(['id', 'name', 'password', 'password_enc', 'tenant_id']);
    expect((await q(`SELECT password, password_enc FROM sip_gateways`)).rows).toEqual([{ password: 'pw-kept', password_enc: null }]);
    expect(await pgCode(() => version({ host: 'h', password_enc: 'v1:x' }, 1))).toBe('23514');
    expect(await pgCode(() => version({ host: 'h', password: 'x' }, 2))).toBe('23514');
    expect(await pgCode(() => version([], 3))).toBe('23514');
    expect(await pgCode(() => version({ host: 'h', password_set: true }, 4))).toBeNull();
    expect((await checks()).map(x => x.conname)).toEqual(['sip_gateway_versions_snapshot_check', 'sip_gateway_versions_version_check']);
  });

  it('a second run succeeds and changes nothing', async () => {
    const before = { cols: await cols(), checks: await checks() };
    await q(SQL);
    expect(await cols()).toEqual(before.cols);
    expect(await checks()).toEqual(before.checks);
  });

  it('the rollback in the file header restores the 054 shape', async () => {
    expect(ROLLBACK).toMatch(/DROP COLUMN IF EXISTS password_enc/);
    await q(ROLLBACK);
    expect(await cols()).toEqual(['id', 'name', 'password', 'tenant_id']);
    expect(await pgCode(() => version({ host: 'h', password_enc: 'v1:x' }, 5))).toBeNull();
    expect(await pgCode(() => version({ host: 'h', password: 'x' }, 6))).toBe('23514');
  });

  it('the live test schema is migrated (column present; snapshot CHECK refuses password_enc)', async () => {
    const { rows } = await query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sip_gateways' AND column_name = 'password_enc'`);
    expect(rows).toHaveLength(1);
    const { rows: [def] } = await query(
      `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'sip_gateway_versions_snapshot_check'
          AND conrelid = 'public.sip_gateway_versions'::regclass`);
    expect(def.d).toContain('password_enc');
  });
});
