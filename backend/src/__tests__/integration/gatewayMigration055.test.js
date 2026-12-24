/**
 * Migration 055 (0-G1, owner decision 5) — global gateway names: schema, stop-on-duplicates, idempotency, rollback.
 * Design: FS-ENGINEERING/feature-briefs/GLOBAL_GATEWAY_NAME_UNIQUENESS.md §14 (tests T11–T15, T20).
 *
 * The migration file runs against a private scratch schema that has the pre-055 shape of `tenants` and
 * `sip_gateways`, so the shared test tables are never locked or changed. The live schema is checked read-only.
 *
 *  M55-1  clean data: columns, index, check and exclusion constraints, comments; rows unchanged (T11)
 *  M55-2  re-running changes nothing (T11)
 *  M55-3  every kind of conflicting data stops the migration, nothing changed, ids only in the message (T14)
 *  M55-4  data that is allowed passes (own deleted names, deleted never-deployed names, NULL tenant outside
 *         the holding set); gateways of a soft-deleted tenant give a notice only (T15)
 *  M55-5  the rollback statements in the file header leave the data and restore today's rules (T20)
 *  M55-6  name_key lower-cases ASCII only, on any database locale
 *  M55-7  the migrated live schema has the extension, columns, index and constraints (T13)
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

process.env.NODE_ENV = 'test';

const { query, pool } = await import('../../db/pool.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const SQL_055 = readFileSync(path.join(here, '../../db/migrations/055_gateway_name_global_unique.sql'), 'utf8');
const ROLLBACK = `
  ALTER TABLE sip_gateways DROP CONSTRAINT IF EXISTS sip_gateways_runtime_name_owner,
                           DROP CONSTRAINT IF EXISTS sip_gateways_holding_needs_tenant;
  DROP INDEX IF EXISTS sip_gateways_runtime_name_unique;
  ALTER TABLE sip_gateways DROP COLUMN IF EXISTS runtime_released_at, DROP COLUMN IF EXISTS name_key;`;

const SCHEMA = `m55_${Date.now()}`;
let c;                      // one dedicated connection, search_path = scratch schema first
const notices = [];

const q = (sql, params) => c.query(sql, params);
const pgCode = async (fn) => { try { await fn(); return null; } catch (e) { return e.code; } };

/** Pre-055 shape of the two tables (015 + 046 + 054 columns that 055 reads). */
async function reset({ fk = true } = {}) {
  // Always schema-qualified: an unqualified DROP would fall through to public when the scratch table is absent.
  await q(`DROP TABLE IF EXISTS ${SCHEMA}.sip_gateways; DROP TABLE IF EXISTS ${SCHEMA}.tenants;`);
  await q(`CREATE TABLE ${SCHEMA}.tenants (id SERIAL PRIMARY KEY, deleted_at TIMESTAMPTZ)`);
  await q(`INSERT INTO ${SCHEMA}.tenants DEFAULT VALUES; INSERT INTO ${SCHEMA}.tenants DEFAULT VALUES; INSERT INTO ${SCHEMA}.tenants DEFAULT VALUES;`);
  await q(`CREATE TABLE ${SCHEMA}.sip_gateways (
             id SERIAL PRIMARY KEY,
             tenant_id INT ${fk ? `REFERENCES ${SCHEMA}.tenants(id) ON DELETE CASCADE` : ''},
             name VARCHAR(64) NOT NULL,
             is_active BOOLEAN NOT NULL DEFAULT true,
             deleted_at TIMESTAMPTZ,
             last_deployed_at TIMESTAMPTZ)`);
  await q(`CREATE UNIQUE INDEX sip_gateways_active_name_unique ON ${SCHEMA}.sip_gateways (tenant_id, name) WHERE deleted_at IS NULL`);
}
/** rows: [tenant, name, { deleted, deployed }] → ids */
async function rows(list) {
  const ids = [];
  for (const [tenant, name, o = {}] of list) {
    ids.push((await q(
      `INSERT INTO sip_gateways (tenant_id, name, deleted_at, last_deployed_at)
       VALUES ($1, $2, CASE WHEN $3 THEN now() END, CASE WHEN $4 THEN now() END) RETURNING id`,
      [tenant, name, !!o.deleted, !!o.deployed])).rows[0].id);
  }
  return ids;
}
async function migrate() {
  try { await q(SQL_055); return null; }
  catch (e) { await q('ROLLBACK').catch(() => {}); return e; }
}
const columns = async () => new Set((await q(
  `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'sip_gateways'`,
  [SCHEMA])).rows.map(r => r.column_name));
const constraints = async (schema = SCHEMA) => (await q(
  `SELECT c.conname, c.contype FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = $1 AND t.relname = 'sip_gateways' AND c.contype IN ('c','x') ORDER BY 1`, [schema])).rows;
const indexes = async (schema = SCHEMA) => (await q(
  `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'sip_gateways' ORDER BY 1`, [schema]))
  .rows.map(r => r.indexname);
const snapshot = async () => (await q(
  `SELECT id, tenant_id, name, deleted_at IS NOT NULL AS d, last_deployed_at IS NOT NULL AS dep FROM sip_gateways ORDER BY id`)).rows;

beforeAll(async () => {
  c = await pool.connect();
  c.on('notice', (n) => notices.push(n.message));
  await c.query(`CREATE SCHEMA ${SCHEMA}`);
  // Only the scratch schema (pg_catalog is always searched): nothing unqualified can reach the shared tables.
  await c.query(`SET search_path = ${SCHEMA}`);
});
afterAll(async () => {
  await c.query(`RESET search_path`).catch(() => {});
  await c.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {});
  c.release();
});
beforeEach(() => { notices.length = 0; });

describe('M55-1/2: clean data migrates; a second run changes nothing', () => {
  it('adds name_key, runtime_released_at, the unique index, both constraints; rows are unchanged', async () => {
    await reset();
    await rows([[1, 'Trunk_A'], [2, 'trunk_b'], [1, 'old_one', { deleted: true, deployed: true }]]);
    const before = await snapshot();
    expect(await migrate()).toBeNull();

    const cols = await columns();
    expect(cols.has('name_key')).toBe(true);
    expect(cols.has('runtime_released_at')).toBe(true);
    expect(await indexes()).toEqual(expect.arrayContaining(['sip_gateways_active_name_unique', 'sip_gateways_runtime_name_unique']));
    expect(await constraints()).toEqual([
      { conname: 'sip_gateways_holding_needs_tenant', contype: 'c' },
      { conname: 'sip_gateways_runtime_name_owner', contype: 'x' },
    ]);
    expect(await snapshot()).toEqual(before);                               // nothing renamed, deleted or changed
    const { rows: keys } = await q(`SELECT name, name_key, runtime_released_at FROM sip_gateways ORDER BY id`);
    expect(keys.map(k => k.name_key)).toEqual(['trunk_a', 'trunk_b', 'old_one']);
    expect(keys.every(k => k.runtime_released_at === null)).toBe(true);
    const { rows: [cm] } = await q(`SELECT col_description('sip_gateways'::regclass, attnum) AS d FROM pg_attribute
                                     WHERE attrelid = 'sip_gateways'::regclass AND attname = 'runtime_released_at'`);
    expect(cm.d).toMatch(/D-2/);
  });

  it('a second run succeeds and changes nothing', async () => {
    const before = { cols: await columns(), cons: await constraints(), idx: await indexes(), data: await snapshot() };
    expect(await migrate()).toBeNull();
    expect(await columns()).toEqual(before.cols);
    expect(await constraints()).toEqual(before.cons);
    expect(await indexes()).toEqual(before.idx);
    expect(await snapshot()).toEqual(before.data);
  });

  it('the new rules hold on the migrated table', async () => {
    expect(await pgCode(() => rows([[2, 'TRUNK_A']]))).toMatch(/^(23505|23P01)$/);          // another tenant, case only
    expect(await pgCode(() => rows([[1, 'trunk_a']]))).toBe('23505');                         // same tenant, second active row
    expect(await pgCode(() => rows([[2, 'OLD_ONE']]))).toBe('23P01');                         // another tenant's deleted deployed name
    expect(await pgCode(() => rows([[1, 'old_one']]))).toBeNull();                            // same tenant re-creates
    expect(await pgCode(() => rows([[null, 'nobody']]))).toBe('23514');                       // no tenant in the holding set
    await q(`UPDATE sip_gateways SET runtime_released_at = now() WHERE name = 'old_one' AND deleted_at IS NOT NULL`);
    await q(`UPDATE sip_gateways SET deleted_at = now() WHERE name = 'old_one' AND deleted_at IS NULL`);
    expect(await pgCode(() => rows([[2, 'old_one']]))).toBeNull();                            // released by D-2 → free
  });
});

describe('M55-3: conflicting data stops the migration; nothing changed; ids only', () => {
  const cases = [
    ['two tenants, case-only names, both active', [[1, 'Trunk1'], [2, 'trunk1']], 'Active gateways sharing a name: {1,2}'],
    ['one tenant, case-only names, both active', [[1, 'Trunk1'], [1, 'TRUNK1']], 'Active gateways sharing a name: {1,2}'],
    ['deleted deployed in A, active in B', [[1, 'trunk1', { deleted: true, deployed: true }], [2, 'trunk1']], 'held by more than one tenant: {1,2}'],
    ['deleted deployed in A and in B', [[1, 'trunk1', { deleted: true, deployed: true }], [2, 'TRUNK1', { deleted: true, deployed: true }]], 'held by more than one tenant: {1,2}'],
    ['active gateway without tenant', [[2, 'ok_one'], [null, 'lost']], 'Gateways without a tenant: 2.'],
    ['deleted deployed gateway without tenant', [[null, 'lost', { deleted: true, deployed: true }]], 'Gateways without a tenant: 1.'],
    ['name with a space', [[1, 'bad name']], 'cannot use: 1.'],
    ['the reserved _ALL_', [[1, '_ALL_']], 'cannot use: 1.'],
  ];
  for (const [label, data, expected] of cases) {
    it(label, async () => {
      await reset();
      await rows(data);
      const before = await snapshot();
      const err = await migrate();
      expect(err?.message).toMatch(/^\[055\] Existing gateways must be resolved first \(nothing was changed\)/);
      expect(err.message).toContain(expected);
      for (const [, name] of data) expect(err.message).not.toContain(name);       // ids only, no names
      const cols = await columns();
      expect(cols.has('name_key')).toBe(false);
      expect(cols.has('runtime_released_at')).toBe(false);
      expect(await constraints()).toEqual([]);
      expect(await indexes()).toEqual(['sip_gateways_active_name_unique', 'sip_gateways_pkey']);
      expect(await snapshot()).toEqual(before);
    });
  }

  it('a gateway whose tenant row is missing', async () => {
    await reset({ fk: false });
    await rows([[1, 'fine'], [99, 'orphan']]);
    const err = await migrate();
    expect(err?.message).toContain('Gateways whose tenant is missing: 2.');
    expect((await columns()).has('name_key')).toBe(false);
  });
});

describe('M55-4: allowed data passes', () => {
  it('own deleted names, deleted never-deployed names of other tenants, NULL tenant outside the holding set', async () => {
    await reset();
    await rows([
      [1, 'trunk1', { deleted: true, deployed: true }], [1, 'Trunk1'],          // same tenant re-created
      [2, 'trunk2', { deleted: true }], [3, 'TRUNK2'],                           // never deployed: free for others
      [null, 'trunk3', { deleted: true }], [3, 'trunk3'],                        // NULL tenant, deleted, never deployed
    ]);
    expect(await migrate()).toBeNull();
    expect(notices.filter(n => n.startsWith('[055]'))).toEqual([]);
  });

  it('gateways of a soft-deleted tenant: migrates, keeps the names held, and gives a notice', async () => {
    await reset();
    await rows([[1, 'gone_trunk']]);
    await q(`UPDATE tenants SET deleted_at = now() WHERE id = 1`);
    expect(await migrate()).toBeNull();
    expect(notices).toContain('[055] Gateways of deleted tenants keep their names reserved until their files are removed: 1');
    expect(await pgCode(() => rows([[2, 'gone_trunk']]))).toMatch(/^(23505|23P01)$/);
  });
});

describe('M55-5: rollback statements', () => {
  it('the file header carries them; they keep the data and restore today\'s rules', async () => {
    for (const s of ['DROP CONSTRAINT IF EXISTS sip_gateways_runtime_name_owner', 'DROP CONSTRAINT IF EXISTS sip_gateways_holding_needs_tenant',
      'DROP INDEX IF EXISTS sip_gateways_runtime_name_unique', 'DROP COLUMN IF EXISTS runtime_released_at, DROP COLUMN IF EXISTS name_key']) {
      expect(SQL_055).toContain(s);
    }
    await reset();
    await rows([[1, 'trunk1'], [2, 'trunk2', { deleted: true, deployed: true }]]);
    expect(await migrate()).toBeNull();
    const before = await snapshot();
    await q(ROLLBACK);
    expect(await snapshot()).toEqual(before);
    expect((await columns()).has('name_key')).toBe(false);
    expect(await constraints()).toEqual([]);
    expect(await pgCode(() => rows([[2, 'TRUNK1'], [3, 'trunk2']]))).toBeNull();     // back to per-tenant rules
    expect(await pgCode(() => rows([[1, 'trunk1']]))).toBe('23505');                 // 046 index still there
  });
});

describe('M55-6: name_key lower-cases ASCII only', () => {
  it('non-ASCII letters keep their case (no locale rule such as Turkish dotted I)', async () => {
    await reset();
    await rows([[1, 'TRUNK_İ_Ä', { deleted: true }]]);    // outside the holding set: not checked by the pre-check
    expect(await migrate()).toBeNull();
    const { rows: [r] } = await q(`SELECT name_key FROM sip_gateways`);
    expect(r.name_key).toBe('trunk_İ_Ä');
  });
});

describe('M55-7: the live schema is migrated', () => {
  it('btree_gist, the columns, the index and both constraints exist on public.sip_gateways', async () => {
    const { rows: ext } = await query(`SELECT 1 FROM pg_extension WHERE extname = 'btree_gist'`);
    expect(ext).toHaveLength(1);
    const { rows: cols } = await query(
      `SELECT column_name, is_generated FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'sip_gateways' AND column_name IN ('name_key','runtime_released_at') ORDER BY 1`);
    expect(cols).toEqual([{ column_name: 'name_key', is_generated: 'ALWAYS' }, { column_name: 'runtime_released_at', is_generated: 'NEVER' }]);
    expect(await indexes('public')).toEqual(expect.arrayContaining(['sip_gateways_active_name_unique', 'sip_gateways_runtime_name_unique']));
    expect(await constraints('public')).toEqual(expect.arrayContaining([
      { conname: 'sip_gateways_holding_needs_tenant', contype: 'c' },
      { conname: 'sip_gateways_runtime_name_owner', contype: 'x' },
    ]));
  });
});
