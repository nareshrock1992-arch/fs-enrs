/**
 * 0-G2 Stage A — the gateway-row helper, keyed fingerprints, inventory without the key, the start-up reconcile,
 * and a static scan of the new files' log/print calls (plan §3, §4 row A, §6 AC2, AC3, AC6, AC7, AC8).
 * The database is a small in-memory fake; the SIP profiles folder is a real temp folder; keys are generated here.
 *
 *  GP-1  resolve: plain wins while non-empty (Stage A); else password_enc decrypted; none → ''; unreadable → throws
 *  GP-2  generator output byte-equal to before (apart from the Generated: line) for every kind of row
 *  GP-3  fingerprints: no key → today's plain SHA-256; key → keyed; plain legacy and old-key values still match
 *  GP-4  inventory: same answers as before with the key / plain password; "unknown" when only an unreadable
 *        encrypted password exists; never throws
 *  GP-5  reconcile: encrypts, is idempotent, repairs a stale value (rollback to old code changed the password),
 *        repairs a value copied from another row, moves old-key values, keys fingerprints that still describe
 *        the saved settings only; no key → skipped with a code; one audit record with counts, no value
 *  GP-7  Super Admin diagnostics: key configured / readable / permissions / old key yes-no and the count of
 *        passwords the current key cannot read; never the key, its id, its path or a gateway id (plan §3)
 *  GP-8  `scripts/gateway-secrets.js`: counts and codes only; no-key and bad-key paths; wrong usage
 *  GP-9  criterion 4: with no key, a gateway whose password exists only encrypted still gives the normal
 *        sofia/gateway/<name>/<number> dial string (calls never need the password)
 *  GP-6  static scan: no logger/console/print call in the new files passes a password, row, params or err object
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createHash, randomBytes } from 'crypto';

const scratch = mkdtempSync(path.join(tmpdir(), 'gw-pw-'));
const root = path.join(scratch, 'sip_profiles').replace(/\\/g, '/');
process.env.FS_SIP_PROFILE_DIR = root;

const store = new Map();     // id → gateway row
const audits = [];
const sqlLog = [];
function answer(sql, params) {
  sqlLog.push({ sql, params });
  if (/INSERT INTO audit_logs/.test(sql)) { audits.push(params); return { rows: [] }; }
  if (/^SELECT id FROM sip_gateways WHERE deleted_at IS NULL ORDER BY id/.test(sql.trim())) {
    return { rows: [...store.values()].filter(r => !r.deleted_at).map(r => ({ id: r.id })) };
  }
  if (/FOR UPDATE/.test(sql)) { const r = store.get(params[0]); return { rows: r && !r.deleted_at ? [{ ...r }] : [] }; }
  if (/^\s*UPDATE sip_gateways SET password_enc = \$2::text WHERE id = \$1/.test(sql)) {
    store.get(params[0]).password_enc = params[1];
    return { rows: [] };
  }
  if (/SELECT \* FROM sip_gateways WHERE id = \$1 AND is_active = true AND deleted_at IS NULL/.test(sql)) {
    const r = store.get(params[0]); return { rows: r && r.is_active && !r.deleted_at ? [{ ...r }] : [] };
  }
  if (/split_part\(password_enc/.test(sql)) return { rows: [{ n: 0 }] };
  if (/password_enc IS NOT NULL AND password_enc <> ''/.test(sql)) {
    return { rows: [...store.values()].filter(r => !r.deleted_at && r.password_enc).map(r => ({ id: r.id, tenant_id: r.tenant_id, password_enc: r.password_enc })) };
  }
  if (/SELECT \* FROM sip_gateways WHERE deleted_at IS NULL ORDER BY id/.test(sql)) {
    return { rows: [...store.values()].filter(r => !r.deleted_at).map(r => ({ ...r })) };
  }
  return { rows: [] };
}
vi.mock('../../services/eslService.js', () => ({
  eslCommand: vi.fn(async () => { throw new Error('ESL not connected'); }),
  eslStatus: () => ({ connected: false, host: '127.0.0.1', port: 65021 }),
}));
vi.mock('../../db/pool.js', () => ({
  query: vi.fn(async (sql, params) => answer(sql, params)),
  withTransaction: vi.fn(async (fn) => fn(async (sql, params) => answer(sql, params))),
  pool: { end: vi.fn(async () => {}) },
}));

const { config } = await import('../../config/index.js');
const { resetSecretBoxCache, decryptSecret, gatewayKeyStatus } = await import('../../services/secretBox.js');
const {
  resolveGatewayPassword, gatewayXmlInput, encryptGatewayPassword, storedGatewayChecksum, gatewayChecksumMatches, keyedGatewayChecksum,
  GATEWAY_PASSWORD_LABEL,
} = await import('../../services/gatewayPassword.js');
const { generateGatewayXml, gatewayContentChecksum } = await import('../../utils/gatewayXmlGenerator.js');
const { gatewayInventory } = await import('../../services/fsServerService.js');
const { reconcileGatewayPasswords, reconcileGatewayPasswordsAtStartup } = await import('../../services/gatewayPasswordReconcile.js');
const { checkGatewayKey, runDiagnostics } = await import('../../services/diagnosticsService.js');
const { resolveDialString } = await import('../../services/dialResolver.js');
const { main: gatewaySecretsMain } = await import('../../../scripts/gateway-secrets.js');

const keyDir = path.join(scratch, 'keys');
mkdirSync(keyDir);
const mkKey = (n) => { const p = path.join(keyDir, n); writeFileSync(p, randomBytes(32).toString('hex'), { mode: 0o400 }); return p; };
const KEY_A = mkKey('a.key');
const KEY_B = mkKey('b.key');
const use = (k, old = '') => { config.gatewaySecrets.keyFile = k; config.gatewaySecrets.oldKeyFile = old; resetSecretBoxCache(); };

const base = { id: 7, tenant_id: 3, name: 'zz_gw', type: 'generic_sip', host: '10.0.0.1', port: 5060, username: 'u1',
  password: 'pw-not-logged', password_enc: null, register: true, caller_id_in_from: false, is_active: true,
  deleted_at: null, deployed_checksum: null, last_deployed_at: null };
const withoutGenerated = (x) => x.replace(/^ {2}Generated: [^\n]*\n/m, '');
const plainSha = (xml) => createHash('sha256').update(withoutGenerated(xml)).digest('hex');
const dec = (row) => decryptSecret(row.password_enc, { label: GATEWAY_PASSWORD_LABEL, rowId: row.id, tenantId: row.tenant_id }).plain;

beforeEach(() => { use(KEY_A); store.clear(); audits.length = 0; sqlLog.length = 0; });
afterAll(() => { use(''); rmSync(scratch, { recursive: true, force: true }); });

describe('GP-1 resolve the plain password', () => {
  it('plain wins while non-empty (Stage A), even next to another encrypted value', () => {
    const row = { ...base, password_enc: encryptGatewayPassword('older', base) };
    expect(resolveGatewayPassword(row)).toBe('pw-not-logged');
  });
  it('no plain value → password_enc decrypted; neither → no password', () => {
    expect(resolveGatewayPassword({ ...base, password: '', password_enc: encryptGatewayPassword('enc-only', base) })).toBe('enc-only');
    expect(resolveGatewayPassword({ ...base, password: null, password_enc: null })).toBe('');
    expect(resolveGatewayPassword({ ...base, password: '', password_enc: '' })).toBe('');
  });
  it('encrypted-only and unreadable → throws a typed code (never an empty password)', () => {
    const enc = encryptGatewayPassword('enc-only', base);
    expect(() => resolveGatewayPassword({ ...base, id: 8, password: null, password_enc: enc })).toThrow(expect.objectContaining({ code: 'GATEWAY_SECRET_UNREADABLE' }));
    use('');
    expect(() => gatewayXmlInput({ ...base, password: null, password_enc: enc })).toThrow(expect.objectContaining({ code: 'GATEWAY_KEY_MISSING' }));
    use(KEY_B);
    expect(() => gatewayXmlInput({ ...base, password: null, password_enc: enc })).toThrow(expect.objectContaining({ code: 'GATEWAY_SECRET_UNREADABLE' }));
  });
});

describe('GP-2 generator output byte-equal to before (AC2)', () => {
  const rows = [
    base,
    { ...base, password: null },
    { ...base, password: '', username: null },
    { ...base, password: `a&b<c>"d'e` },
    { ...base, register: false, caller_id_in_from: true, port: null, type: null },
  ];
  for (const [i, row] of rows.entries()) {
    it(`row ${i}: through the helper = what the generator wrote from the row before`, () => {
      expect(withoutGenerated(generateGatewayXml(gatewayXmlInput(row)))).toBe(withoutGenerated(generateGatewayXml(row)));
    });
  }
  it('encrypted-only row: the same file as the plain row it came from', () => {
    const enc = { ...base, password: null, password_enc: encryptGatewayPassword(base.password, base) };
    expect(withoutGenerated(generateGatewayXml(gatewayXmlInput(enc)))).toBe(withoutGenerated(generateGatewayXml(base)));
  });
});

describe('GP-3 fingerprints', () => {
  const xml = generateGatewayXml(base);
  it('no key: exactly today\'s plain SHA-256 (gatewayContentChecksum)', () => {
    use('');
    expect(storedGatewayChecksum(xml)).toBe(gatewayContentChecksum(xml));
    expect(storedGatewayChecksum(xml)).toBe(plainSha(xml));
    expect(gatewayChecksumMatches(xml, plainSha(xml))).toBe(true);
  });
  it('Stage A writes the plain SHA-256 even with the key (rollback / rotation never re-register)', () => {
    expect(storedGatewayChecksum(xml)).toBe(gatewayContentChecksum(xml));
    use(KEY_B, KEY_A);
    expect(storedGatewayChecksum(xml)).toBe(gatewayContentChecksum(xml));
  });
  it('comparison accepts keyed values (current / old key) for Stage B, and the plain one', () => {
    const keyedA = keyedGatewayChecksum(xml);
    expect(keyedA).toMatch(/^[0-9a-f]{64}$/);
    expect(keyedA).not.toBe(plainSha(xml));
    expect(gatewayChecksumMatches(xml, keyedA)).toBe(true);
    expect(gatewayChecksumMatches(xml, plainSha(xml))).toBe(true);
    expect(gatewayChecksumMatches(generateGatewayXml({ ...base, password: 'other' }), keyedA)).toBe(false);
    expect(gatewayChecksumMatches(xml, null)).toBe(false);
    use(KEY_B, KEY_A);
    expect(gatewayChecksumMatches(xml, keyedA)).toBe(true);          // rotation: still recognised
    expect(keyedGatewayChecksum(xml)).not.toBe(keyedA);
    use(KEY_B);
    expect(gatewayChecksumMatches(xml, keyedA)).toBe(false);         // another key only: not this file
  });
  it('the Generated: line is not part of the fingerprint', () => {
    const later = xml.replace(/Generated: [^\n]*/, 'Generated: 2099-01-01T00:00:00.000Z');
    expect(storedGatewayChecksum(later)).toBe(storedGatewayChecksum(xml));
  });
});

describe('GP-4 inventory (AC3)', () => {
  const ext = `${root}/external`;
  beforeEach(() => { rmSync(root, { recursive: true, force: true }); mkdirSync(ext, { recursive: true }); });
  const kinds = async () => Object.fromEntries((await gatewayInventory()).files.map(f => [f.file, f.kind]));

  it('with a plain password: legacy / edited as before, with or without the key', async () => {
    store.set(7, { ...base, last_deployed_at: new Date() });
    store.set(9, { ...base, id: 9, name: 'zz_edit', last_deployed_at: new Date() });
    writeFileSync(`${ext}/zz_gw.xml`, generateGatewayXml(base));
    writeFileSync(`${ext}/zz_edit.xml`, generateGatewayXml({ ...base, name: 'zz_edit', host: '10.9.9.9' }));
    expect(await kinds()).toEqual({ 'external/zz_edit.xml': 'edited', 'external/zz_gw.xml': 'legacy' });
    use('');
    expect(await kinds()).toEqual({ 'external/zz_edit.xml': 'edited', 'external/zz_gw.xml': 'legacy' });
  });

  it('encrypted-only: legacy with the key; "unknown" without it (no guess, no crash, no content)', async () => {
    store.set(7, { ...base, password: null, password_enc: encryptGatewayPassword(base.password, base), last_deployed_at: new Date() });
    writeFileSync(`${ext}/zz_gw.xml`, generateGatewayXml(base));
    expect(await kinds()).toEqual({ 'external/zz_gw.xml': 'legacy' });
    use('');
    const inv = await gatewayInventory();
    expect(inv.files).toEqual([expect.objectContaining({ file: 'external/zz_gw.xml', kind: 'unknown', gateway_id: 7, tenant_id: 3 })]);
    expect(inv.missing).toEqual([]);
    expect(JSON.stringify(inv)).not.toContain(base.password);
  });
});

describe('GP-5 start-up reconcile (AC1, AC7)', () => {
  const put = (row) => { store.set(row.id, { ...row }); return store.get(row.id); };

  it('no key: skipped with a code, nothing read or written, start-up wrapper never throws', async () => {
    use('');
    put(base);
    expect(await reconcileGatewayPasswords()).toMatchObject({ skipped: true, code: 'GATEWAY_KEY_MISSING' });
    expect(sqlLog).toEqual([]);
    await expect(reconcileGatewayPasswordsAtStartup()).resolves.toMatchObject({ skipped: true });
  });

  it('encrypts every plain password once; a second run changes nothing (idempotent); one audit record, counts only', async () => {
    put(base);
    put({ ...base, id: 8, name: 'zz_two', password: 'pw-two' });
    put({ ...base, id: 9, name: 'zz_none', password: null });
    put({ ...base, id: 10, name: 'zz_deleted', password: 'pw-del', deleted_at: new Date() });
    const r1 = await reconcileGatewayPasswords();
    expect(r1.counts).toMatchObject({ checked: 3, encrypted: 2, repaired: 0, rekeyed: 0, unchanged: 1, failed: 0 });
    expect(dec(store.get(7))).toBe('pw-not-logged');
    expect(dec(store.get(8))).toBe('pw-two');
    expect(store.get(9).password_enc).toBeNull();
    expect(store.get(10).password_enc).toBeNull();                 // deleted: left alone
    expect(audits).toHaveLength(1);
    expect(audits[0][1]).toBe('gateway.password_reconcile');
    expect(audits[0][5]).toBeNull();                               // platform record
    const encBefore = store.get(7).password_enc;
    const r2 = await reconcileGatewayPasswords();
    expect(r2.counts).toMatchObject({ checked: 3, encrypted: 0, repaired: 0, rekeyed: 0, unchanged: 3 });
    expect(store.get(7).password_enc).toBe(encBefore);
    expect(audits).toHaveLength(1);                                // nothing changed → no second record
    // no statement carried a plain password; the audit holds counts only
    const sent = JSON.stringify(sqlLog.map(s => s.params ?? []));
    expect(sent).not.toContain('pw-not-logged');
    expect(sent).not.toContain('pw-two');
  });

  it('repairs a stale value: older code changed the plain password after a rollback (AC7)', async () => {
    put({ ...base, password: 'newer-pw', password_enc: encryptGatewayPassword('older-pw', base) });
    expect((await reconcileGatewayPasswords()).counts).toMatchObject({ repaired: 1 });
    expect(dec(store.get(7))).toBe('newer-pw');
    expect((await reconcileGatewayPasswords()).counts).toMatchObject({ repaired: 0, unchanged: 1 });
  });

  it('a value copied from another gateway row does not decrypt here and is replaced (AC6)', async () => {
    const other = encryptGatewayPassword('pw-not-logged', { id: 99, tenant_id: 3 });
    put({ ...base, password_enc: other });
    expect((await reconcileGatewayPasswords()).counts).toMatchObject({ repaired: 1 });
    expect(store.get(7).password_enc).not.toBe(other);
    expect(dec(store.get(7))).toBe('pw-not-logged');
  });

  it('values under GATEWAY_KEY_FILE_OLD move to the current key; rekey also moves encrypted-only values', async () => {
    put(base);
    put({ ...base, id: 8, name: 'zz_enc_only', password: null, password_enc: encryptGatewayPassword('enc-only', { id: 8, tenant_id: 3 }) });
    await reconcileGatewayPasswords();
    use(KEY_B, KEY_A);
    const newId = gatewayKeyStatus().keyId;
    expect((await reconcileGatewayPasswords()).counts).toMatchObject({ rekeyed: 1 });
    expect(store.get(7).password_enc.split(':')[1]).toBe(newId);
    expect(store.get(8).password_enc.split(':')[1]).not.toBe(newId);        // reconcile leaves encrypted-only rows
    const r = await reconcileGatewayPasswords({ rekey: true });
    expect(r.counts).toMatchObject({ rekeyed: 1, failed: 0 });
    expect(store.get(8).password_enc.split(':')[1]).toBe(newId);
    expect(dec(store.get(8))).toBe('enc-only');
    expect(audits.at(-1)[1]).toBe('gateway.password_rekey');
    use(KEY_B);                                                          // old key file removed: all still readable
    expect(dec(store.get(7))).toBe('pw-not-logged');
    expect(dec(store.get(8))).toBe('enc-only');
  });

  it('Stage A: fingerprints are never rewritten (byte-for-byte unchanged), and no statement names the column', async () => {
    const xml = generateGatewayXml(base);
    const deployedByOldCode = plainSha(xml);
    put({ ...base, deployed_checksum: deployedByOldCode });
    const oldFile = plainSha(generateGatewayXml({ ...base, host: '10.0.0.99' }));   // saved, not deployed yet
    put({ ...base, id: 8, name: 'zz_pending', deployed_checksum: oldFile });
    await reconcileGatewayPasswords();
    use(KEY_B, KEY_A);
    await reconcileGatewayPasswords({ rekey: true });
    expect(store.get(7).deployed_checksum).toBe(deployedByOldCode);
    expect(store.get(8).deployed_checksum).toBe(oldFile);
    expect(sqlLog.some(s => /deployed_checksum/.test(s.sql))).toBe(false);
    expect(gatewayChecksumMatches(xml, store.get(7).deployed_checksum)).toBe(true);   // old-code deploy: not pending
  });

  it('a failing row is counted with its code; the others go on', async () => {
    put(base);
    put({ ...base, id: 8, name: 'zz_two', password: 'pw-two' });
    const { withTransaction } = await import('../../db/pool.js');
    withTransaction.mockImplementationOnce(async () => { throw Object.assign(new Error('lock timeout for pw-not-logged'), { code: '55P03' }); });
    const r = await reconcileGatewayPasswords();
    expect(r.counts).toMatchObject({ failed: 1, encrypted: 1 });
    expect(r.errors).toEqual(['55P03']);
    expect(JSON.stringify(r)).not.toContain('pw-not-logged');
  });
});

describe('GP-7 Super Admin diagnostics: trunk password key', () => {
  const keyText = (p) => readFileSync(p, 'utf8').trim();
  const leaks = (out, keyPath) => {
    const j = JSON.stringify(out);
    expect(j).not.toContain(keyText(keyPath));
    expect(j).not.toContain(keyText(keyPath).slice(0, 16));
    expect(j).not.toContain(path.basename(keyPath));
    expect(j).not.toContain(keyDir.replace(/\\/g, '/'));
    expect(j).not.toContain(keyDir);
    const id = gatewayKeyStatus().keyId;
    if (id) expect(j).not.toContain(id);
  };

  it('key loaded, every password readable: pass, yes/no answers and count 0', async () => {
    store.set(7, { ...base, password_enc: encryptGatewayPassword(base.password, base) });
    const c = await checkGatewayKey();
    expect(c.status).toBe('pass');
    expect(c.gateway_key).toEqual({ configured: true, readable: true, valid: true, permissions_too_open: false,
      old_key_present: false, gateways_unreadable_with_current_key: 0,
      config_versions_unreadable_with_current_key: 0 });   // D4: Config Center versions use the same key
    leaks(c, KEY_A);
  });

  it('values the current key cannot read (other key, copied row) are counted, with the old key present', async () => {
    store.set(7, { ...base, password_enc: encryptGatewayPassword(base.password, base) });            // key A
    store.set(8, { ...base, id: 8, name: 'zz_copy', password_enc: store.get(7).password_enc });        // copied: other row
    store.set(9, { ...base, id: 9, name: 'zz_deleted', password_enc: 'v1:00000000:a:b:c', deleted_at: new Date() });
    use(KEY_B, KEY_A);
    store.set(10, { ...base, id: 10, name: 'zz_b', password_enc: encryptGatewayPassword('pw-b', { id: 10, tenant_id: 3 }) });
    const c = await checkGatewayKey();
    expect(c.status).toBe('warn');
    expect(c.gateway_key).toMatchObject({ old_key_present: true, gateways_unreadable_with_current_key: 2 });
    expect(c.detail).toMatch(/2 gateway password\(s\) cannot be read/);
    leaks(c, KEY_A); leaks(c, KEY_B);
  });

  it('not configured → warn; unreadable or not 64 hex → fail; no path or content in the answer', async () => {
    use('');
    expect((await checkGatewayKey())).toMatchObject({ status: 'warn', gateway_key: { configured: false, readable: false, valid: false } });
    const missing = path.join(keyDir, 'missing.key');
    use(missing);
    const m = await checkGatewayKey();
    expect(m).toMatchObject({ status: 'fail', gateway_key: { configured: true, readable: false, valid: false } });
    expect(JSON.stringify(m)).not.toContain('missing.key');
    const bad = path.join(keyDir, 'bad.key');
    writeFileSync(bad, 'secret-not-hex-content');
    use(bad);
    const b = await checkGatewayKey();
    expect(b).toMatchObject({ status: 'fail', gateway_key: { configured: true, readable: true, valid: false } });
    expect(JSON.stringify(b)).not.toContain('secret-not-hex-content');
    expect(JSON.stringify(b)).not.toContain('bad.key');
  });

  it.skipIf(process.platform === 'win32')('a key file others can read → warn, permissions_too_open', async () => {
    const open = path.join(keyDir, 'open.key');
    writeFileSync(open, randomBytes(32).toString('hex'), { mode: 0o644 });
    use(open);
    const c = await checkGatewayKey();
    expect(c).toMatchObject({ status: 'warn', gateway_key: { valid: true, permissions_too_open: true } });
    leaks(c, open);
  });

  it('the full diagnostics answer carries the check and gateway_key (what the Super Admin sees)', async () => {
    const d = await runDiagnostics();
    expect(d.checks.map(c => c.label)).toContain('Trunk Password Key (GATEWAY_KEY_FILE)');
    expect(d.gateway_key).toMatchObject({ configured: true, valid: true });
    leaks(d, KEY_A);
  }, 30000);
});

describe('GP-8 gateway:encrypt / gateway:rekey command', () => {
  const run = async (mode) => { const lines = []; const code = await gatewaySecretsMain(mode, { say: (l) => lines.push(l) }); return { code, out: lines.join('\n') }; };

  it('encrypt: counts only, exit 0; nothing secret printed', async () => {
    store.set(7, { ...base });
    const r = await run('encrypt');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/encrypt: checked 1, encrypted 1, repaired 0, rekeyed 0, unchanged 0, failed 0/);
    expect(r.out).toMatch(/values under another key left: 0/);
    expect(r.out).not.toContain(base.password);
    expect(r.out).not.toContain('v1:');
    expect(r.out).not.toContain(readFileSync(KEY_A, 'utf8').trim().slice(0, 16));
    expect(r.out).not.toContain(gatewayKeyStatus().keyId);
  });

  it('no key: the code only, exit 1, nothing read; bad key: GATEWAY_KEY_INVALID, exit 1', async () => {
    store.set(7, { ...base });
    use('');
    const a = await run('encrypt');
    expect(a).toEqual({ code: 1, out: expect.stringContaining('no encryption key: GATEWAY_KEY_MISSING') });
    expect(sqlLog).toEqual([]);
    const bad = path.join(keyDir, 'bad-cmd.key');
    writeFileSync(bad, 'not-a-key-secret-text');
    use(bad);
    const b = await run('rekey');
    expect(b.code).toBe(1);
    expect(b.out).toContain('GATEWAY_KEY_INVALID');
    expect(b.out).not.toContain('not-a-key-secret-text');
    expect(b.out).not.toContain('bad-cmd.key');
  });

  it('a database error prints its code only (no message, no parameters); wrong usage exits 2', async () => {
    const { query } = await import('../../db/pool.js');
    query.mockImplementationOnce(async () => { throw Object.assign(new Error('boom pw-not-logged'), { code: '57P01', _params: ['pw-not-logged'] }); });
    const r = await run('encrypt');
    expect(r).toEqual({ code: 1, out: '[gateway-secrets] failed: 57P01' });
    expect((await run('something')).code).toBe(2);
  });
});

describe('GP-9 calls never need the password (criterion 4)', () => {
  it('no key + encrypted-only gateway: the normal gateway dial string', async () => {
    store.set(7, { ...base, password: null, password_enc: encryptGatewayPassword(base.password, base) });
    use('');
    const r = await resolveDialString({ gatewayId: 7, mobileNumber: '15551110001' });
    expect(r.dialString).toBe('sofia/gateway/zz_gw/15551110001');
    expect(r.mode).toBe('gateway');
  });
});

describe('GP-6 static scan of the new files (AC8)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const files = [
    '../../services/secretBox.js', '../../services/gatewayPassword.js', '../../services/gatewayPasswordReconcile.js',
    '../../../scripts/gateway-secrets.js',
  ].map(f => path.join(here, f));

  // Every call to a logger/console/print, with its arguments (balanced parentheses; strings removed).
  function calls(src) {
    const out = [];
    const re = /\b(?:log|logger|console)\.(?:debug|info|warn|error|log|audit|exception)\s*\(|\bsay\s*\(|process\.std(?:out|err)\.write\s*\(/g;
    let m;
    while ((m = re.exec(src))) {
      let depth = 1; let i = m.index + m[0].length; let quote = null;
      while (i < src.length && depth > 0) {
        const ch = src[i];
        if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = null; }
        else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
        else if (ch === '(') depth++;
        else if (ch === ')') depth--;
        i++;
      }
      out.push(src.slice(m.index, i));
    }
    return out;
  }
  // Removes string contents; keeps the expressions inside template literals (${...}), which are values.
  function stripStrings(s) {
    let out = ''; let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === "'" || ch === '"') {
        i++; while (i < s.length && s[i] !== ch) { if (s[i] === '\\') i++; i++; } i++; out += '""';
      } else if (ch === '`') {
        i++;
        while (i < s.length && s[i] !== '`') {
          if (s[i] === '\\') { i += 2; continue; }
          if (s[i] === '$' && s[i + 1] === '{') {
            let depth = 1; i += 2; let expr = '';
            while (i < s.length && depth > 0) { if (s[i] === '{') depth++; else if (s[i] === '}') depth--; if (depth > 0) expr += s[i]; i++; }
            out += ` ${expr} `; continue;
          }
          i++;
        }
        i++;
      } else { out += ch; i++; }
    }
    return out;
  }
  // Allowed: err?.code / err.code, codeOf(err), r.code, counts. Forbidden: a bare err/row/params/password/plain/key.
  const FORBIDDEN = /\b(err|error|row|rows|params|password|plain|key|keyHex|hex|text|stored|d)\b(?!\s*(?:\?\.|\.)\s*code\b)/;

  const flagged = (src) => calls(src).some(c => FORBIDDEN.test(stripStrings(c.slice(c.indexOf('(') + 1))
    .replace(/codeOf\(\s*err\s*\)/g, '').replace(/\b(\w+):\s*/g, '')));
  it('the scan itself flags bad calls and passes code-only ones', () => {
    expect(flagged("log.warn({ err }, 'x');")).toBe(true);
    expect(flagged("log.warn({ code: 'A', error: err }, 'x');")).toBe(true);
    expect(flagged("logger.info('saved', { row });")).toBe(true);
    expect(flagged("console.error('[boot] failed:', err);")).toBe(true);
    expect(flagged("say(`value ${row.password}`);")).toBe(true);
    expect(flagged("log.warn({ ...ids, password: gw.password }, 'x');")).toBe(true);
    expect(flagged("log.warn({ code: err?.code }, 'the password was not read');")).toBe(false);
    expect(flagged("say(`failed: ${codeOf(err)}`);")).toBe(false);
  });

  it('finds the calls it scans', () => {
    const all = files.flatMap(f => calls(readFileSync(f, 'utf8')));
    expect(all.length).toBeGreaterThanOrEqual(8);
  });

  // Files changed by 0-G2 that also handle the gateway row or its password: every log/print call in the whole
  // file. Error messages (err.message) are allowed here (FreeSWITCH / file errors, existing behaviour); a
  // password, the plain value, the XML or file text, the generator input, a whole row or a whole error object is not.
  const changed = [
    '../../controllers/gatewayController.js', '../../services/gatewayDeployment.js', '../../services/gatewayRemoval.js',
    '../../services/fsServerService.js', '../../services/diagnosticsService.js',
  ].map(f => path.join(here, f));
  const SECRETS = /\b(password|password_enc|plain|xml|xmlInput|text)\b|\b(err|error|e|gw|row|rows|current|locked|first|params|d|r|file|check)\b(?!\s*(?:\?\.|\.|\[))/;
  it('the wider scan flags a password or a whole row and passes ids and messages', () => {
    const bad = (src) => calls(src).some(c => SECRETS.test(stripStrings(c.slice(c.indexOf('(') + 1)).replace(/\b(\w+):\s*/g, '')));
    expect(bad("logger.warn({ ...log, pw: gw.password }, 'x');")).toBe(true);
    expect(bad("logger.warn({ gw }, 'x');")).toBe(true);
    expect(bad("console.error('failed', err);")).toBe(true);
    expect(bad("logger.warn({ module: 'm', gatewayId, tenantId: gw.tenant_id, gateway: gw.name, err: err.message }, 'x');")).toBe(false);
  });
  for (const f of changed) {
    it(`${path.basename(f)} (whole file): no log call passes a password, file text, a row or an error object`, () => {
      const found = calls(readFileSync(f, 'utf8'));
      for (const c of found) {
        const body = stripStrings(c.slice(c.indexOf('(') + 1)).replace(/\b(\w+):\s*/g, '');
        expect(body, c).not.toMatch(SECRETS);
      }
    });
  }

  for (const f of files) {
    it(`${path.basename(f)}: no call passes a secret, a row, params or an error object`, () => {
      for (const c of calls(readFileSync(f, 'utf8'))) {
        const body = stripStrings(c.slice(c.indexOf('(') + 1))
          .replace(/codeOf\(\s*err\s*\)/g, '')              // the script's code-only helper
          .replace(/\b(\w+):\s*/g, '');                       // object keys are names, not values
        expect(body, c).not.toMatch(FORBIDDEN);
      }
    });
  }
});
