/**
 * D4 — secrets in Config Center against the real test database (plan enrs-d4-config-center-secrets.md §2, §3).
 * The key is generated for this run in a temp folder; FreeSWITCH files are temp files; dummy secrets only.
 *
 *  CS-1  migration 060 on a scratch schema: two columns + format CHECK, data kept, re-run, header rollback;
 *        the live test schema is migrated and validateSchema's REQUIRED list names both columns
 *  CS-2  deploy through the real VersionManager / AuditLogger: masked xml_content, exact copy encrypted for the
 *        row (INSERT + UPDATE in one transaction), keyed checksum; no stored column holds a secret
 *  CS-3  rollback round trip with the key (exact text incl. the secret); a "masked" row is refused before writing
 *  CS-4  the media-deletion and gateway-removal checks still find their references in the masked text
 *  CS-5  reconcile of pre-D4 rows on the real tables: masked + encrypted, idempotent; without the key "masked"
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createHash, randomBytes } from 'crypto';
import { SAMPLES } from '../fixtures/configSecrets/samples.js';

process.env.NODE_ENV = 'test';
const scratch = mkdtempSync(path.join(tmpdir(), 'd4-cs-int-'));
process.env.PLATFORM_DATA_DIR = path.join(scratch, 'data');
const KEY = path.join(scratch, 'gateway.key');
writeFileSync(KEY, randomBytes(32).toString('hex'), { mode: 0o400 });
process.env.GATEWAY_KEY_FILE = KEY;

const { query, pool } = await import('../../db/pool.js');
const { config } = await import('../../config/index.js');
const { resetSecretBoxCache, keyedChecksum } = await import('../../services/secretBox.js');
const { DeploymentManager } = await import('../../../platform/configuration/deploy/DeploymentManager.js');
const { EventSocketProvider } = await import('../../../platform/configuration/providers/EventSocketProvider.js');
const { maskText } = await import('../../../platform/configuration/secrets/secretFields.js');
const { decryptVersionContent } = await import('../../../platform/configuration/secrets/versionSecrets.js');
const { reconcileConfigSecrets } = await import('../../../platform/configuration/secrets/configSecretsReconcile.js');
const { findMediaReferences } = await import('../../services/mediaDependencyService.js');
const { dialStringPattern } = await import('../../services/gatewayRemoval.js');

const TS = Date.now();
const SECRETS = ['D4dummyEslPw31', 'D4intNewPw5521', 'D4dummyDialPw15', 'D4dummyDialPw16', 'D4dummyPin8841'];
const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
const withoutKey = async (fn) => {
  config.gatewaySecrets.keyFile = ''; resetSecretBoxCache();
  try { return await fn(); } finally { config.gatewaySecrets.keyFile = KEY; resetSecretBoxCache(); }
};
let tenant;
const conf = path.join(scratch, 'conf');
const eslFile = path.join(conf, 'autoload_configs', 'event_socket.conf.xml');
const driver = {
  resolveConfigPath: (rel) => path.join(conf, rel),
  reloadXml: async () => ({ success: true, output: '+OK' }),
  isConnected: async () => true,
};
const provider = new EventSocketProvider(driver);
const dm = new DeploymentManager({ loadGatewayNames: async () => new Set() });
const ctx = () => ({ tenantId: tenant, userId: null });
const rowsOfTenant = async () => (await query(`SELECT * FROM config_versions WHERE tenant_id = $1 ORDER BY id`, [tenant])).rows;
const auditsOfTenant = async () => (await query(`SELECT * FROM config_audit_log WHERE tenant_id = $1 ORDER BY id`, [tenant])).rows;
const assertNoSecretStored = async () => {
  const j = JSON.stringify([(await rowsOfTenant()).map(({ xml_content_enc: _enc, ...r }) => r), await auditsOfTenant()]);
  for (const s of SECRETS) expect(j).not.toContain(s);
};

beforeAll(async () => {
  tenant = (await query(`INSERT INTO tenants (name, code, is_active) VALUES ($1,$2,true) RETURNING id`,
    [`D4CS-${TS}`, `d4cs-${TS}`])).rows[0].id;
  mkdirSync(path.dirname(eslFile), { recursive: true });
  writeFileSync(eslFile, SAMPLES['event-socket'].xml);
});

afterAll(async () => {
  await query(`DELETE FROM config_audit_log WHERE tenant_id = $1`, [tenant]).catch(() => {});
  await query(`DELETE FROM config_versions WHERE tenant_id = $1`, [tenant]).catch(() => {});
  await query(`DELETE FROM tenants WHERE id = $1`, [tenant]).catch(() => {});
  delete process.env.GATEWAY_KEY_FILE;
  rmSync(scratch, { recursive: true, force: true });
});

describe('CS-1 migration 060', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const SQL = readFileSync(path.join(here, '../../db/migrations/060_config_versions_secrets.sql'), 'utf8');
  const header = SQL.replace(/\r\n/g, '\n').split('\n');
  const from = header.findIndex((l) => /^-- Rollback of the schema/.test(l)) + 1;
  const to = header.findIndex((l, i) => i >= from && !l.startsWith('--   '));
  const ROLLBACK = header.slice(from, to).map((l) => l.replace(/^--\s+/, '')).join('\n');
  const SCHEMA = `m60_${TS}`;
  let c;
  const q = (sql, params) => c.query(sql, params);
  const cols = async () => (await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'config_versions'`, [SCHEMA]))
    .rows.map((r) => r.column_name).sort();
  const pgCode = async (fn) => { try { await fn(); return null; } catch (e) { return e.code; } };

  beforeAll(async () => {
    c = await pool.connect();
    await c.query(`CREATE SCHEMA ${SCHEMA}`);
    await c.query(`SET search_path = ${SCHEMA}`);
    await q(`CREATE TABLE ${SCHEMA}.config_versions (id SERIAL PRIMARY KEY, tenant_id INT, provider_id VARCHAR(64) NOT NULL,
               xml_content TEXT NOT NULL, checksum VARCHAR(64) NOT NULL)`);
    await q(`INSERT INTO ${SCHEMA}.config_versions (provider_id, xml_content, checksum) VALUES ('vars', '<include/>', 'x')`);
  });
  afterAll(async () => {
    await c.query('RESET search_path').catch(() => {});
    await c.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {});
    c.release();
  });

  it('adds the two columns and the format CHECK; existing rows untouched', async () => {
    await q(SQL);
    expect(await cols()).toEqual(['checksum', 'content_format', 'id', 'provider_id', 'tenant_id', 'xml_content', 'xml_content_enc']);
    expect((await q(`SELECT xml_content, content_format, xml_content_enc FROM config_versions`)).rows)
      .toEqual([{ xml_content: '<include/>', content_format: null, xml_content_enc: null }]);
    expect(await pgCode(() => q(`UPDATE config_versions SET content_format = 'bogus'`))).toBe('23514');
    for (const f of ['masked+enc-v1', 'masked', 'legacy-plain']) {
      expect(await pgCode(() => q(`UPDATE config_versions SET content_format = $1`, [f]))).toBeNull();
    }
  });

  it('a second run succeeds and changes nothing; the header rollback removes both columns', async () => {
    const before = await cols();
    await q(SQL);
    expect(await cols()).toEqual(before);
    expect(ROLLBACK).toMatch(/DROP COLUMN IF EXISTS xml_content_enc/);
    await q(ROLLBACK);
    expect(await cols()).toEqual(['checksum', 'id', 'provider_id', 'tenant_id', 'xml_content']);
  });

  it('the live test schema is migrated', async () => {
    const live = (await query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'config_versions'`))
      .rows.map((r) => r.column_name);
    expect(live).toEqual(expect.arrayContaining(['xml_content_enc', 'content_format']));
    const src = readFileSync(path.join(here, '../../db/validateSchema.js'), 'utf8');
    expect(src).toMatch(/config_versions: \[[\s\S]*'xml_content_enc', 'content_format'/);
  });
});

describe('CS-2 / CS-3 deploy and rollback on the real tables', () => {
  it('deploy: masked + encrypted copy, keyed checksum; rollback restores the exact file; a masked row is refused', async () => {
    const v1Text = readFileSync(eslFile, 'utf8');
    const d1 = await dm.deploy(provider, [{ op: 'set', key: 'listen-ip', value: '127.0.0.2' }], ctx());
    const d1Text = readFileSync(eslFile, 'utf8');
    expect(d1Text).toBe(v1Text.replace('127.0.0.1', '127.0.0.2'));
    let [row] = await rowsOfTenant();
    expect(row).toMatchObject({ id: d1.versionId, content_format: 'masked+enc-v1', checksum: keyedChecksum(d1Text) });
    expect(row.xml_content).toBe(maskText(d1Text, 'event-socket'));
    expect(decryptVersionContent(row).plain).toBe(d1Text);

    await dm.deploy(provider, [{ op: 'set', key: 'password', value: 'D4intNewPw5521' }], ctx());
    expect(readFileSync(eslFile, 'utf8')).toContain('D4intNewPw5521');
    const rb = await dm.rollback(provider, d1.versionId, ctx());
    expect(readFileSync(eslFile, 'utf8')).toBe(d1Text);                         // exact, incl. the original password
    row = (await rowsOfTenant()).find((r) => r.id === rb.versionId);
    expect(decryptVersionContent(row).plain).toBe(d1Text);                       // re-encrypted for the new row

    const masked = await withoutKey(() => dm.deploy(provider, [{ op: 'set', key: 'listen-ip', value: '127.0.0.3' }], ctx()));
    expect((await rowsOfTenant()).find((r) => r.id === masked.versionId)).toMatchObject({ content_format: 'masked', xml_content_enc: null });
    await dm.deploy(provider, [{ op: 'set', key: 'listen-ip', value: '127.0.0.4' }], ctx());
    const before = readFileSync(eslFile, 'utf8');
    const count = (await rowsOfTenant()).length;
    const err = await dm.rollback(provider, masked.versionId, ctx()).catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: 'ROLLBACK_NOT_AVAILABLE' });
    expect(readFileSync(eslFile, 'utf8')).toBe(before);
    expect((await rowsOfTenant()).length).toBe(count);
    await assertNoSecretStored();
  });
});

describe('CS-4 safety searches still work on the masked text', () => {
  it('media deletion finds the active dialplan version; gateway removal matches sofia/gateway/<name>', async () => {
    const s = SAMPLES['dialplan:default:d4_custom.xml'];
    const { rows: [{ id }] } = await query(
      `INSERT INTO config_versions (tenant_id, provider_id, file_path, version_num, xml_content, checksum, is_active, content_format)
       VALUES ($1, 'dialplan:default:d4_custom.xml', 'dialplan/default/d4_custom.xml', 1, $2, $3, true, 'masked') RETURNING id`,
      [tenant, maskText(s.xml, 'dialplan:default:d4_custom.xml'), sha('x')]);
    const refs = await findMediaReferences(query, { fs_path: '/usr/share/freeswitch/sounds/1700000000_d4_welcome.wav' });
    expect(refs.references).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'platform_config', id: String(id) })]));
    const { rows } = await query(`SELECT id FROM config_versions WHERE is_active = true AND lower(xml_content) ~ $1::text AND id = $2`,
      [dialStringPattern('d4trunk'), id]);
    expect(rows).toEqual([{ id }]);
    await assertNoSecretStored();
  });
});

describe('CS-5 reconcile of pre-D4 rows', () => {
  const insertLegacy = async (xml) => (await query(
    `INSERT INTO config_versions (tenant_id, provider_id, file_path, version_num, xml_content, checksum, is_active, diff_summary, deploy_meta)
     VALUES ($1, 'conference', 'conference.conf.xml', $2, $3, $4, false, $5, $6::jsonb) RETURNING id`,
    [tenant, 100 + Math.floor(Math.random() * 1e6), xml, sha(xml), '~ default___pin: "D4dummyPin8841" → "x2"',
      JSON.stringify({ steps: [{ output: 'pin=D4dummyPin8841' }] })])).rows[0].id;

  it('with the key: exact text encrypted, the rest masked, keyed checksum; a second run changes nothing', async () => {
    const xml = SAMPLES.conference.xml;
    const id = await insertLegacy(xml);
    await query(`INSERT INTO config_audit_log (tenant_id, provider_id, action, file_path, status, deploy_meta, error)
                 VALUES ($1, 'conference', 'deploy', 'x', 'failed', $2::jsonb, $3)`,
      [tenant, JSON.stringify({ diffSummary: '~ default___pin: "D4dummyPin8841" → "x2"' }), 'bad pin=D4dummyPin8841']);
    const r1 = await reconcileConfigSecrets();
    expect(r1.counts.failed).toBe(0);
    const row = (await rowsOfTenant()).find((r) => r.id === id);
    expect(row).toMatchObject({ content_format: 'masked+enc-v1', checksum: keyedChecksum(xml), diff_summary: '~ default___pin: •••• (changed)' });
    expect(decryptVersionContent(row).plain).toBe(xml);
    await assertNoSecretStored();
    const snap = JSON.stringify([await rowsOfTenant(), await auditsOfTenant()]);
    const r2 = await reconcileConfigSecrets();
    expect(r2.counts.failed).toBe(0);
    expect(JSON.stringify([await rowsOfTenant(), await auditsOfTenant()])).toBe(snap);
  });

  it('without the key: masked, format "masked"', async () => {
    const id = await insertLegacy(SAMPLES.conference.xml);
    await withoutKey(() => reconcileConfigSecrets());
    expect((await rowsOfTenant()).find((r) => r.id === id)).toMatchObject({ content_format: 'masked', xml_content_enc: null });
    await assertNoSecretStored();
  });
});
