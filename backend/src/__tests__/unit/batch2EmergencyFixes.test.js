/**
 * Batch 2 — emergency fixes (FS-ENGINEERING/feature-briefs/ENRS_BATCH2_EMERGENCY_FIXES.md).
 *   0e         tenant audit view: scope, cross-tenant, platform rows, detail cleaning, writer tenant source.
 *   ISSUE-002  /contacts/by-pin is gone for every role.
 *   ISSUE-006  MODERATOR_JOIN cannot be newly chosen; a saved value saves unchanged.
 *   ISSUE-007  the 7 not-enforced conference settings cannot be changed; saved values round-trip.
 * REAL routers, auth and rbac with REAL JWTs; the database is mocked and the SQL parameters are asserted.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const db = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../db/pool.js', () => ({ query: db.query, withTransaction: vi.fn(), pool: { connect: vi.fn() } }));
vi.mock('../../services/eslService.js', () => ({
  eslStatus: () => ({ connected: false }), confList: vi.fn(), confKick: vi.fn(), confMute: vi.fn(), confUnmute: vi.fn(), confPlay: vi.fn(),
}));

// 0d: sessions are not the subject here — every verified token counts as a live session (fixtures/trustedSessions.js).
vi.mock('../../services/sessionService.js', async (orig) => (await import('../fixtures/trustedSessions.js')).trustedSessions(await orig()));

const { config } = await import('../../config/index.js');
const { errorHandler } = await import('../../middleware/asyncHandler.js');
const auditRouter = (await import('../../routes/v1/audit.js')).default;
const { tenantSafeDetails } = await import('../../routes/v1/audit.js');
const { writeAudit } = await import('../../services/fsServerService.js');
const ers = await import('../../controllers/ersController.js');

const tok = (c) => jwt.sign(c, config.jwt.accessSecret, { expiresIn: '15m' });
const as = (t) => ({ Authorization: `Bearer ${t}` });
const SA = tok({ id: 1, role: 'SUPER_ADMIN', tenantId: null });
const A10 = tok({ id: 3, role: 'ADMIN', tenantId: 10 });
const A20 = tok({ id: 5, role: 'ADMIN', tenantId: 20 });
const SUP10 = tok({ id: 8, role: 'SUPERVISOR', tenantId: 10 });
const OP10 = tok({ id: 4, role: 'OPERATOR', tenantId: 10 });
const V10 = tok({ id: 9, role: 'VIEWER', tenantId: 10 });

beforeEach(() => { db.query.mockReset(); vi.spyOn(console, 'error').mockImplementation(() => {}); });

// ── 0e: audit view ────────────────────────────────────────────────────────────────────────────────────
describe('0e audit view', () => {
  const app = express();
  app.use('/audit', auditRouter);
  app.use(errorHandler);
  const listCall = () => db.query.mock.calls.find(([s]) => /LIMIT \$8 OFFSET \$9/.test(s));
  const countCall = () => db.query.mock.calls.find(([s]) => /COUNT\(\*\)/.test(s));
  const row = (over = {}) => ({ id: 1, action: 'ivr.deploy.success', entity_type: 'ivr_files', entity_id: 'u', created_at: 't',
    user_id: 3, tenant_id: 10, user_email: 'a@t10', details: {
      outcome: 'success', message: 'ok', reload_message: '+OK [Success] 127.0.0.1:8021',
      files: [{ file: 'enrs_ivr.xml', backup: '.enrs_ivr.xml.bak' }], internal_key: 'present', scope_tenant_id: 10,
      nested: { fs_path: '/opt/freeswitch/x', where: '/opt/freeswitch/scripts/ivr_executor.lua', keep: 'yes' } },
    ...over });
  beforeEach(() => db.query.mockImplementation(async (sql) => {
    if (/COUNT\(\*\)/.test(sql)) return { rows: [{ total: 1 }] };
    if (/LIMIT \$8/.test(sql)) return { rows: [row()] };
    return { rows: [] };
  }));

  it('SUPERVISOR, OPERATOR, VIEWER: 403; no token: 401', async () => {
    for (const t of [SUP10, OP10, V10]) expect((await request(app).get('/audit').set(as(t))).status).toBe(403);
    expect((await request(app).get('/audit')).status).toBe(401);
  });

  it('tenant ADMIN: SQL is scoped to the token tenant (column only), whatever audit_tenant_id says', async () => {
    const r = await request(app).get('/audit?audit_tenant_id=20').set(as(A10));
    expect(r.status).toBe(200);
    const [sql, p] = listCall();
    expect(p[5]).toBeNull();          // the Super Admin tenant filter is ignored for a tenant admin
    expect(p[6]).toBe(10);            // own tenant from the signed token
    expect(sql).toMatch(/\$7::int\s+IS NULL OR a\.tenant_id = \$7/);
    expect(countCall()[1][6]).toBe(10);
    // the action / entity lists are scoped too
    const lists = db.query.mock.calls.filter(([s]) => /SELECT DISTINCT/.test(s));
    expect(lists).toHaveLength(2);
    for (const [, lp] of lists) expect(lp).toEqual([10]);
  });

  it('cross-tenant: another tenant admin is scoped to its own tenant, never 10', async () => {
    await request(app).get('/audit?audit_tenant_id=10').set(as(A20));
    expect(listCall()[1][6]).toBe(20);
  });

  it('platform and pre-057 rows (tenant_id NULL) never match a tenant scope: the scope is the column, not details', async () => {
    await request(app).get('/audit').set(as(A10));
    const [sql] = listCall();
    // the only details->>'tenant_id' match is inside the Super Admin filter ($6), which is NULL for a tenant admin
    expect(sql).toMatch(/\(\$6::int\s+IS NULL OR a\.tenant_id = \$6 OR \(a\.tenant_id IS NULL AND a\.details->>'tenant_id' = \$6::text\)\)/);
    expect(sql).not.toMatch(/\$7[^)]*details/);
  });

  it('SUPER_ADMIN: unscoped, audit_tenant_id filter still finds old rows via details.tenant_id', async () => {
    const r = await request(app).get('/audit?audit_tenant_id=10').set(as(SA));
    expect(r.status).toBe(200);
    const [, p] = listCall();
    expect(p[5]).toBe(10);
    expect(p[6]).toBeNull();
    expect(r.body.entries[0].details.reload_message).toContain('8021');   // platform sees everything
  });

  it('tenant ADMIN: platform details removed (paths, ESL reply, key state, backups)', async () => {
    const r = await request(app).get('/audit').set(as(A10));
    const d = r.body.entries[0].details;
    expect(d).toEqual({ outcome: 'success', message: 'ok', nested: { where: '[server path]', keep: 'yes' } });
    expect(JSON.stringify(r.body)).not.toMatch(/8021|opt\/freeswitch|enrs_ivr|internal_key/);
  });

  it('tenant ADMIN: another tenant\'s user (e.g. a platform admin) is shown as "Platform administrator", no user id', async () => {
    db.query.mockImplementation(async (sql) => {
      if (/COUNT/.test(sql)) return { rows: [{ total: 1 }] };
      if (/LIMIT \$8/.test(sql)) return { rows: [row({ user_id: 1, user_email: 'Platform administrator' })] };
      return { rows: [] };
    });
    const r = await request(app).get('/audit').set(as(A10));
    expect(r.body.entries[0]).toMatchObject({ user_id: null, user_email: 'Platform administrator' });
    expect(listCall()[0]).toMatch(/u\.tenant_id = \$7 THEN u\.email/);
  });

  it('tenantSafeDetails keeps tenant data and handles arrays / null', () => {
    expect(tenantSafeDetails(null)).toBeNull();
    expect(tenantSafeDetails([{ host: 'x', ok: 1 }])).toEqual([{ ok: 1 }]);
    expect(tenantSafeDetails({ tenant_id: 10, changed_fields: ['name'], caller: '0501234567' }))
      .toEqual({ tenant_id: 10, changed_fields: ['name'], caller: '0501234567' });
    expect(tenantSafeDetails({ p: 'C:\\fs\\x.lua' })).toEqual({ p: '[server path]' });
  });

  it('tenantSafeDetails replaces paths and addresses INSIDE texts (deploy error messages)', () => {
    expect(tenantSafeDetails({ message: "EACCES: open '/usr/share/freeswitch/scripts/ivr_executor.lua' failed" }))
      .toEqual({ message: "EACCES: open '[server path]' failed" });
    expect(tenantSafeDetails({ message: 'Audio file not found on disk: /var/lib/enrs/a.wav, check it' }).message)
      .toBe('Audio file not found on disk: [server path], check it');
    expect(tenantSafeDetails({ message: 'FreeSWITCH at 127.0.0.1:8021 did not answer' }).message).toBe('FreeSWITCH at [server] did not answer');
    expect(tenantSafeDetails({ note: 'ratio 3/4, Service=English' }).note).toBe('ratio 3/4, Service=English');
    expect(tenantSafeDetails({ note: 'due 12/25/2026 and file=/opt/fs/a.lua' }).note).toBe('due 12/25/2026 and file=[server path]');
  });

  it('tenant ADMIN: the user filter only matches users of its own tenant', async () => {
    await request(app).get('/audit?user_id=1').set(as(A10));
    const [sql, p] = listCall();
    expect(p[4]).toBe(1);
    expect(sql).toMatch(/\$5 IN \(SELECT id FROM users WHERE tenant_id = \$7\)/);
  });
});

// ── 0e: writers ─────────────────────────────────────────────────────────────────────────────────────────
describe('0e audit writers', () => {
  it('writeAudit stores the given tenant in the column, NULL by default (platform)', async () => {
    const tq = vi.fn().mockResolvedValue({ rows: [] });
    await writeAudit(tq, 3, 'a', 'e', 7, { x: 1 }, 10);
    await writeAudit(tq, 3, 'a', 'e', 7, { tenant_id: 99 });
    expect(tq.mock.calls[0][0]).toMatch(/tenant_id\) VALUES \(\$1,\$2,\$3,\$4,\$5,\$6\)/);
    expect(tq.mock.calls[0][1][5]).toBe(10);
    expect(tq.mock.calls[1][1][5]).toBeNull();     // details.tenant_id is never copied implicitly
  });

  it('every INSERT INTO audit_logs in the backend names tenant_id, or is a documented platform writer', async () => {
    const { readFileSync, readdirSync, statSync } = await import('fs');
    const { join } = await import('path');
    const root = new URL('../..', import.meta.url).pathname.replace(/^\/([a-z]:)/i, '$1');
    const files = [];
    const walk = (d) => { for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) { if (!/__tests__|migrations|node_modules/.test(f)) walk(p); }
      else if (p.endsWith('.js')) files.push(p);
    } };
    walk(root);
    const PLATFORM = /settings\.js$|eslService\.js$/;     // global settings, ESL events: Super Admin only
    const missing = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/INSERT INTO audit_logs \(([^)]*)\)/g)) {
        if (!m[1].includes('tenant_id') && !PLATFORM.test(f)) missing.push(`${f}: ${m[1]}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

// ── 0e: records belong to the tenant that owns the affected object, also for a Super Admin's action ──────
describe('0e owner tenant for Super Admin actions', () => {
  it('conference control by a Super Admin is recorded for the room\'s tenant; a failed lookup = platform record', async () => {
    vi.resetModules();
    vi.doMock('../../services/conferenceOwnership.js', () => ({
      findConferenceOwners: vi.fn(async (rooms) => new Map(rooms[0] === 'ers_73_p' ? [['ers_73_p', 472]] : [])),
      canAccessConference: () => true,
    }));
    const { auditConferenceAction } = await import('../../middleware/conferenceAccess.js');
    db.query.mockResolvedValue({ rows: [] });
    const run = (room, user) => new Promise((resolve) => auditConferenceAction(
      { method: 'POST', params: { room }, path: '/kick', user, headers: {} }, {}, resolve));
    await run('ers_73_p', { id: 1, role: 'SUPER_ADMIN', tenantId: null });
    await run('unknown_room', { id: 1, role: 'SUPER_ADMIN', tenantId: null });
    await run('ers_73_p', { id: 3, role: 'ADMIN', tenantId: 472 });
    const tenants = db.query.mock.calls.filter(([s]) => /conference_control/.test(s)).map(([, prm]) => prm[3]);
    expect(tenants).toEqual([472, null, 472]);
    vi.doUnmock('../../services/conferenceOwnership.js');
  });

  it('report export: the tenant whose data was exported, checked to exist', async () => {
    const src = (await import('fs')).readFileSync(new URL('../../routes/v1/reports.js', import.meta.url), 'utf8');
    expect(src).toMatch(/'report_exported', 'report', \$2, \$3, \(SELECT id FROM tenants WHERE id = \$4::int\)\)/);
    expect(src).toMatch(/JSON\.stringify\(\{ tenant_id: req\.user\?\.tenantId \?\? null, filters, rows \}\),\s+effectiveTenantId\(req\)\]/);
  });
});

// ── ISSUE-002 ───────────────────────────────────────────────────────────────────────────────────────────
describe('ISSUE-002 /contacts/by-pin retired', () => {
  it('404 for every role, and no database query', async () => {
    const app = express();
    app.use(express.json());
    app.use('/contacts', (await import('../../routes/v1/contacts.js')).default);
    app.use(errorHandler);
    db.query.mockResolvedValue({ rows: [] });
    for (const t of [SA, A10, SUP10, OP10, V10]) {
      const r = await request(app).get('/contacts/by-pin?pin=1234').set(as(t));
      expect(r.status).toBe(404);
    }
    expect(db.query.mock.calls.filter(([s]) => /ens_configurations|ens_contacts/.test(s))).toEqual([]);
    expect(ers.getByPin).toBeUndefined();
    expect((await import('../../controllers/contactController.js')).getByPin).toBeUndefined();
  });
});

// ── ISSUE-006 / ISSUE-007 ──────────────────────────────────────────────────────────────────────────────
describe('ISSUE-006 / 007 not-available ERS settings', () => {
  const saved = (over = {}) => ({ recording_trigger: 'CONFERENCE_CREATED', ...ers.NOT_ENFORCED_DEFAULTS, ...over });

  it('create: defaults pass, any non-default not-enforced value or MODERATOR_JOIN is refused', () => {
    expect(ers.notEnforcedChange({ ...ers.NOT_ENFORCED_DEFAULTS, recording_trigger: 'FIRST_PARTICIPANT' }, null)).toBeNull();
    for (const [k, v] of [['max_participants', 5], ['conference_lock', true], ['auto_destroy', false], ['allow_external', true],
      ['allow_duplicate_responders', true], ['moderator_required', true], ['bridge_timeout_sec', 30]]) {
      const e = ers.notEnforcedChange({ ...ers.NOT_ENFORCED_DEFAULTS, [k]: v }, null);
      expect(e?.status, k).toBe(400);
      expect(e.message).toContain(k);
    }
    expect(ers.notEnforcedChange({ recording_trigger: 'MODERATOR_JOIN' }, null).message).toMatch(/Moderator joins.*not available yet/);
  });

  it('update: sending the saved values back (as the screen does) is accepted, even non-default ones', () => {
    const cur = saved({ max_participants: 12, conference_lock: true, bridge_timeout_sec: '45', recording_trigger: 'MODERATOR_JOIN' });
    expect(ers.notEnforcedChange({ max_participants: 12, conference_lock: true, bridge_timeout_sec: 45, recording_trigger: 'MODERATOR_JOIN' }, cur)).toBeNull();
    expect(ers.notEnforcedChange({}, cur)).toBeNull();                                  // omitted = unchanged
    expect(ers.notEnforcedChange({ recording_trigger: 'FIRST_PARTICIPANT' }, cur)).toBeNull(); // leaving MODERATOR_JOIN is fine
  });

  it('update: a change is refused; a new MODERATOR_JOIN is refused', () => {
    expect(ers.notEnforcedChange({ moderator_required: true }, saved()).status).toBe(400);
    expect(ers.notEnforcedChange({ max_participants: 13 }, saved({ max_participants: 12 })).status).toBe(400);
    expect(ers.notEnforcedChange({ recording_trigger: 'MODERATOR_JOIN' }, saved()).status).toBe(400);
  });

  const app = express();
  app.use(express.json());
  app.post('/c', (req, res, next) => { req.user = { id: 3, role: 'ADMIN', tenantId: 10 }; next(); }, ers.createConfiguration);
  app.put('/c/:id', (req, res, next) => { req.user = { id: 3, role: 'ADMIN', tenantId: 10 }; next(); }, ers.updateConfiguration);
  app.use(errorHandler);

  it('API create: 400 with a plain message, nothing written', async () => {
    const r = await request(app).post('/c').send({ name: 'x', organization_id: 1, moderator_required: true });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/not enforced yet.*moderator_required/);
    expect(db.query.mock.calls.filter(([s]) => /INSERT INTO ers_configurations/.test(s))).toEqual([]);
  });

  it('API update: a saved MODERATOR_JOIN and saved non-default values save unchanged (UPDATE runs); other triggers save', async () => {
    const cur = saved({ recording_trigger: 'MODERATOR_JOIN', max_participants: 12, conference_lock: true });
    // The UPDATE runs through guardedQuery → withTransaction; capture the SQL it is given, then stop.
    const { withTransaction } = await import('../../db/pool.js');
    const reachUpdate = async (body, row) => {
      db.query.mockReset();
      db.query.mockImplementation(async (sql) => (/SELECT recording_trigger/.test(sql) ? { rows: [row] } : { rows: [] }));
      const written = [];
      withTransaction.mockReset();
      withTransaction.mockImplementation(async (fn) => fn(async (sql) => {
        written.push(sql);
        if (/UPDATE ers_configurations/.test(sql)) throw Object.assign(new Error('stop after UPDATE'), { status: 418 });
        return { rows: [] };
      }));
      const r = await request(app).put('/c/73').send(body);
      return { status: r.status, updated: written.some((s) => /UPDATE ers_configurations/.test(s)) };
    };
    for (const [body, row] of [
      [{ recording_trigger: 'MODERATOR_JOIN', max_participants: 12, conference_lock: true }, cur],
      [{ recording_trigger: 'FIRST_PARTICIPANT' }, saved()],
      [{ recording_trigger: 'CONFERENCE_CREATED', name: 'renamed' }, saved({ recording_trigger: 'FIRST_PARTICIPANT' })],
    ]) {
      const out = await reachUpdate(body, row);
      expect(out.updated, JSON.stringify(body)).toBe(true);    // passed the refusal check and reached the write
      expect(out.status).toBe(418);                           // stopped at the UPDATE, not refused (400)
    }
    withTransaction.mockReset();
  });

  it('API update: change refused before any UPDATE; read is tenant-scoped; unknown/other-tenant id 404', async () => {
    db.query.mockResolvedValueOnce({ rows: [saved()] });
    const r = await request(app).put('/c/73').send({ bridge_timeout_sec: 60 });
    expect(r.status).toBe(400);
    expect(db.query.mock.calls[0][1]).toEqual(['73', 10]);
    expect(db.query.mock.calls.filter(([s]) => /UPDATE ers_configurations/.test(s))).toEqual([]);
    db.query.mockReset();
    db.query.mockResolvedValueOnce({ rows: [] });
    expect((await request(app).put('/c/99').send({ name: 'n' })).status).toBe(404);
    expect(db.query.mock.calls.filter(([s]) => /UPDATE ers_configurations/.test(s))).toEqual([]);
  });
});
