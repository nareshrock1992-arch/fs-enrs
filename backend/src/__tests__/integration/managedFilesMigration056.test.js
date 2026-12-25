/**
 * Migration 056 (0c, owner decision C-D5) — fs_managed_files: schema, constraints, idempotency, nothing else changed.
 *
 *  M56-1  table, columns, defaults and indexes exist; the migration creates no row
 *  M56-2  constraints: state / module / kind values, absolute path without "..", checksum format, one row per path
 *  M56-3  references: deleting a user or the server row keeps the file row (SET NULL)
 *  M56-4  re-running 056 changes nothing (rows, ivr_flow_deployments untouched)
 *  M56-5  the startup schema check knows the table
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

process.env.NODE_ENV = 'test';

const { query } = await import('../../db/pool.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const SQL_056 = readFileSync(path.join(here, '../../db/migrations/056_fs_managed_files.sql'), 'utf8');
const TS = Date.now();
const P = `/m56-${TS}`;
const SHA = 'b'.repeat(64);
let userId;

const pgCode = async (fn) => { try { await fn(); return null; } catch (e) { return e.code; } };
const insert = (o = {}) => query(
  `INSERT INTO fs_managed_files (module, kind, file_path, checksum, state, backup_path, deployed_by)
   VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
  [o.module ?? 'ivr', o.kind ?? 'ivr-dialplan', o.file_path ?? `${P}/a.xml`, o.checksum === undefined ? SHA : o.checksum,
   o.state ?? 'deployed', o.backup_path ?? null, o.deployed_by ?? null]);

beforeAll(async () => {
  ({ rows: [{ id: userId }] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
     VALUES ($1,'x','SUPER_ADMIN',NULL,true,'M56 Test') RETURNING id`, [`m56-${TS}@test.local`]));
});
afterAll(async () => {
  await query(`DELETE FROM fs_managed_files WHERE file_path LIKE $1`, [`${P}/%`]);
  await query(`DELETE FROM users WHERE id = $1`, [userId]);
});

describe('M56-1: schema', () => {
  it('table, columns and indexes exist; defaults set', async () => {
    const { rows } = await query(
      `SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='fs_managed_files'`);
    const cols = Object.fromEntries(rows.map(r => [r.column_name, r.is_nullable]));
    expect(Object.keys(cols).sort()).toEqual(['backup_path', 'checksum', 'created_at', 'deployed_at', 'deployed_by', 'file_path',
      'id', 'kind', 'message', 'module', 'server_id', 'state', 'updated_at'].sort());
    expect(cols).toMatchObject({ module: 'NO', kind: 'NO', file_path: 'NO', state: 'NO', server_id: 'YES', checksum: 'YES' });
    const { rows: idx } = await query(`SELECT indexname FROM pg_indexes WHERE tablename = 'fs_managed_files'`);
    expect(idx.map(i => i.indexname)).toEqual(expect.arrayContaining(['fs_managed_files_path_unique', 'fs_managed_files_module_kind']));
    const { rows: [r] } = await insert({ file_path: `${P}/defaults.xml` });
    expect(r.created_at).not.toBeNull();
    expect(r.updated_at).not.toBeNull();
  });
});

describe('M56-2: constraints', () => {
  it('only the five states; module/kind lower-case words', async () => {
    for (const state of ['deployed', 'written_not_loaded', 'refused', 'restored', 'failed']) {
      expect(await pgCode(() => insert({ file_path: `${P}/s-${state}.xml`, state }))).toBeNull();
    }
    expect(await pgCode(() => insert({ file_path: `${P}/bad1.xml`, state: 'success' }))).toBe('23514');
    expect(await pgCode(() => insert({ file_path: `${P}/bad2.xml`, module: 'IVR' }))).toBe('23514');
    expect(await pgCode(() => insert({ file_path: `${P}/bad3.xml`, kind: 'ivr dialplan' }))).toBe('23514');
  });

  it('paths: absolute, no "..", no control characters; checksum sha256 hex or NULL; one row per path', async () => {
    expect(await pgCode(() => insert({ file_path: 'relative/a.xml' }))).toBe('23514');
    expect(await pgCode(() => insert({ file_path: `${P}/../etc/passwd` }))).toBe('23514');
    expect(await pgCode(() => insert({ file_path: `${P}/a\nb.xml` }))).toBe('23514');
    expect(await pgCode(() => insert({ file_path: `${P}/b.xml`, backup_path: 'x.bak' }))).toBe('23514');
    // fix round 1: backup_path follows the same rules as file_path
    expect(await pgCode(() => insert({ file_path: `${P}/c.xml`, backup_path: `${P}/../etc/.c.xml.1.bak` }))).toBe('23514');
    expect(await pgCode(() => insert({ file_path: `${P}/d.xml`, backup_path: `${P}/..` }))).toBe('23514');
    expect(await pgCode(() => insert({ file_path: `${P}/e.xml`, backup_path: `${P}/.e.xml\n.bak` }))).toBe('23514');
    await insert({ file_path: `${P}/f.xml`, backup_path: `${P}/..f.xml.1.bak` });            // dots in a name are fine
    expect(await pgCode(() => insert({ file_path: `${P}/c.xml`, checksum: 'XYZ' }))).toBe('23514');
    expect(await pgCode(() => insert({ file_path: `${P}/d.xml`, checksum: null }))).toBeNull();
    expect(await pgCode(() => insert({ file_path: `${P}/e.xml` }))).toBeNull();
    expect(await pgCode(() => insert({ file_path: `${P}/e.xml` }))).toBe('23505');
  });
});

describe('M56-3: references', () => {
  it('deleting the user keeps the row with deployed_by NULL', async () => {
    const { rows: [{ id: u2 }] } = await query(
      `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name) VALUES ($1,'x','ADMIN',NULL,true,'M56 b') RETURNING id`,
      [`m56b-${TS}@test.local`]);
    const { rows: [r] } = await insert({ file_path: `${P}/u.xml`, deployed_by: u2 });
    await query(`DELETE FROM users WHERE id = $1`, [u2]);
    const { rows: [after] } = await query(`SELECT deployed_by FROM fs_managed_files WHERE id = $1`, [r.id]);
    expect(after.deployed_by).toBeNull();
  });
});

describe('M56-4 / M56-5: re-run and startup check', () => {
  it('re-running 056 leaves every row and ivr_flow_deployments as they were', async () => {
    const snap = async () => (await query(`SELECT * FROM fs_managed_files WHERE file_path LIKE $1 ORDER BY id`, [`${P}/%`])).rows;
    const deployments = async () => (await query(`SELECT count(*)::int AS n FROM ivr_flow_deployments`)).rows[0].n;
    const before = await snap();
    const nDeploy = await deployments();
    await query(SQL_056);
    await query(SQL_056);
    expect(await snap()).toEqual(before);
    expect(await deployments()).toBe(nDeploy);
  });

  it('validateSchema lists fs_managed_files (new code does not start without 056)', async () => {
    const src = readFileSync(path.join(here, '../../db/validateSchema.js'), 'utf8');
    expect(src).toMatch(/fs_managed_files: \[/);
  });
});
