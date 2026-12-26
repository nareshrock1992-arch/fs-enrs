/**
 * The authorization boundary: SUPER_ADMIN reaches everything the product supports;
 * tenant roles never reach platform-wide actions. REAL routers, auth and rbac with REAL
 * JWTs. Handlers are stubbed where reaching them is the whole assertion, so "not 403"
 * means the request passed authorization.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const db = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../db/pool.js', () => ({ query: db.query, withTransaction: vi.fn(), pool: { connect: vi.fn() } }));
vi.mock('../../services/eslService.js', () => ({ eslStatus: () => ({ connected: false }) }));

const handled = vi.hoisted(() => (req, res) => res.json({ reached: true }));
const stubAll = vi.hoisted(() => (names) => Object.fromEntries(names.map(n => [n, handled])));
vi.mock('../../controllers/ivrController.js', () => stubAll(['bindNumber','createFlow','deleteFlow','getFlowById','getVersion','listFlows','listVersions','publishFlow','unbindNumber','updateFlow','validateFlow']));
vi.mock('../../controllers/ivrTemplates.js', () => ({ BUILTIN_IVR_TEMPLATES: {}, listTemplates: handled, createFromTemplate: handled }));
vi.mock('../../controllers/gatewayController.js', () => stubAll(['createGateway','deleteGateway','deployGatewayRoute','listGateways','updateGateway','listHeldGateways','removeFromServerRoute']));
vi.mock('../../controllers/deploymentController.js', () => stubAll(['listCategories', 'listAudio', 'scanAudio', 'uploadAudio', 'audioUploadMiddleware', 'deployAudio',
  'streamAudio', 'deleteAudio', 'listFlowStatus', 'previewDeploy', 'triggerDeploy', 'deployHistory', 'triggerRedeployAll', 'getDiagnostics', 'triggerReloadXml',
  'getPaths', 'getEslStatus', 'disableLegacyExtensionRoute']));

// 0d: sessions are not the subject here — every verified token counts as a live session (fixtures/trustedSessions.js).
vi.mock('../../services/sessionService.js', async (orig) => (await import('../fixtures/trustedSessions.js')).trustedSessions(await orig()));

const { config } = await import('../../config/index.js');
const { errorHandler } = await import('../../middleware/asyncHandler.js');
const { requireInternalKey } = await import('../../middleware/rbac.js');

const app = express();
app.use(express.json());
app.use('/settings', (await import('../../routes/v1/settings.js')).default);
app.use('/gateways', (await import('../../routes/v1/gateways.js')).default);
app.use('/ivr', (await import('../../routes/v1/ivr.js')).default);
app.use('/deployment', (await import('../../routes/v1/deployment.js')).default);
app.use(errorHandler);

const tok = (c) => jwt.sign(c, config.jwt.accessSecret, { expiresIn: '15m' });
const as = (t) => ({ Authorization: `Bearer ${t}` });
const SA = tok({ id: 1, role: 'SUPER_ADMIN', tenantId: null });
const A10 = tok({ id: 3, role: 'ADMIN', tenantId: 10 });
const SUP10 = tok({ id: 8, role: 'SUPERVISOR', tenantId: 10 });
const OP10 = tok({ id: 4, role: 'OPERATOR', tenantId: 10 });
const V10 = tok({ id: 9, role: 'VIEWER', tenantId: 10 });
const U = '3f2b8c1e-9a4d-4e2f-8b1a-0c9d8e7f6a5b';

beforeEach(() => {
  db.query.mockReset();
  db.query.mockResolvedValue({ rows: [{ key: 'k', value: 'v' }] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
const writes = () => db.query.mock.calls.filter(([s]) => /system_settings|UPDATE feature_flags/.test(s));
const audits = () => db.query.mock.calls.filter(([s]) => /INSERT INTO audit_logs/.test(s));

const GLOBAL = [
  ['put', '/settings/test_mode_enabled', { value: 'true' }],
  ['patch', '/settings/feature-flags/some_flag', { is_enabled: true }],
  ['post', '/deployment/redeploy-all', {}],
  ['post', '/deployment/diagnostics/reloadxml', {}],
  ['post', '/deployment/diagnostics/disable-legacy-extension', {}],
];

describe('platform-wide actions are SUPER_ADMIN only', () => {
  it.each(GLOBAL)('%s %s: tenant ADMIN 403, SUPER_ADMIN passes', async (m, p, body) => {
    expect((await request(app)[m](p).set(as(A10)).send(body)).status).toBe(403);
    expect(writes()).toHaveLength(0);
    expect((await request(app)[m](p).set(as(SA)).send(body)).status).toBe(200);
  });
  it('a claimed role or tenant in the request changes nothing', async () => {
    const r = await request(app).put('/settings/x?role=SUPER_ADMIN').set(as(A10)).send({ value: 1, role: 'SUPER_ADMIN', tenant_id: null });
    expect(r.status).toBe(403);
  });
  it('tenant ADMIN keeps read access to settings', async () => {
    expect((await request(app).get('/settings').set(as(A10))).status).toBe(200);
    expect((await request(app).get('/settings').set(as(OP10))).status).toBe(403);
  });
  it('GET /settings: SUPER_ADMIN gets every row as stored; tenant ADMIN only the seeded keys, others masked', async () => {
    const rows = [
      { key: 'app_name', value: 'fs-enrs', value_json: null, description: 'Application display name' },
      { key: 'test_mode_caller_id', value: '5551234567', value_json: null, description: 'd' },
      { key: 'smtp_password', value: 'SECRET-VALUE', value_json: { p: 'SECRET-JSON' }, description: null },
    ];
    db.query.mockResolvedValue({ rows });
    const sa = await request(app).get('/settings').set(as(SA));
    expect(sa.status).toBe(200);
    expect(sa.body).toEqual(rows);
    const a = await request(app).get('/settings').set(as(A10));
    expect(a.status).toBe(200);
    expect(a.body).toEqual([rows[0], rows[1], { key: 'smtp_password', value: null, value_json: null, description: null, masked: true }]);
    expect(JSON.stringify(a.body)).not.toContain('SECRET');
  });
  it.each([[SA, 200], [A10, 403], [SUP10, 403], [OP10, 403], [V10, 403]])('GET /settings/esl/status is SUPER_ADMIN only (%#)', async (t, code) => {
    expect((await request(app).get('/settings/esl/status').set(as(t))).status).toBe(code);
  });
  it('global changes are audited by key, never with the value', async () => {
    await request(app).put('/settings/test_mode_caller_id').set(as(SA)).send({ value: 'SECRET-VALUE' });
    await request(app).patch('/settings/feature-flags/f1').set(as(SA)).send({ is_enabled: true });
    expect(audits().map(([, p]) => [p[0], p[1], p[2]])).toEqual([
      [1, 'global_setting_changed', 'test_mode_caller_id'], [1, 'feature_flag_changed', 'f1']]);
    expect(JSON.stringify(audits())).not.toContain('SECRET-VALUE');
  });
  it('validation applies to SUPER_ADMIN too', async () => {
    expect((await request(app).put('/settings/bad%20key').set(as(SA)).send({ value: 'x' })).status).toBe(400);
    expect((await request(app).put('/settings/ok').set(as(SA)).send({})).status).toBe(400);
  });
});

describe('deployment diagnostics are SUPER_ADMIN only (0a)', () => {
  const DIAG = ['/deployment/diagnostics', '/deployment/diagnostics/paths', '/deployment/diagnostics/esl'];
  it.each(DIAG)('GET %s: SUPER_ADMIN 200; ADMIN, OPERATOR, SUPERVISOR, VIEWER 403; no token 401', async (p) => {
    expect((await request(app).get(p).set(as(SA))).status).toBe(200);
    for (const t of [A10, OP10, SUP10, V10]) {
      const r = await request(app).get(p).set(as(t));
      expect(r.status).toBe(403);
      expect(r.body.reached).toBeUndefined();
    }
    expect((await request(app).get(p)).status).toBe(401);
  });
  it('the rest of the Deployment page keeps its roles (ADMIN and OPERATOR still list flows)', async () => {
    for (const t of [SA, A10, OP10]) expect((await request(app).get('/deployment/flows').set(as(t))).status).toBe(200);
  });
});

describe('SUPER_ADMIN is not blocked by ordinary role checks', () => {
  const ROUTES = [
    ['post', '/ivr'], ['put', `/ivr/${U}`], ['delete', `/ivr/${U}`], ['post', `/ivr/${U}/publish`], ['post', `/ivr/${U}/validate`],
    ['patch', `/ivr/${U}/bind`], ['patch', `/ivr/${U}/unbind`],
  ];
  // Gateway changes reach live FreeSWITCH configuration: ADMIN and SUPER_ADMIN only (0-G1, owner direction D9).
  const GATEWAY_WRITES = [
    ['post', '/gateways'], ['put', '/gateways/1'], ['delete', '/gateways/1'], ['post', '/gateways/1/deploy'],
    ['post', '/gateways/1/remove-from-server'], ['get', '/gateways/held'],   // D-2
  ];
  it.each(ROUTES)('%s %s reaches the handler', async (m, p) => {
    expect((await request(app)[m](p).set(as(SA)).send({})).status).toBe(200);
  });
  it.each(ROUTES)('%s %s: ADMIN and SUPERVISOR keep access, OPERATOR does not', async (m, p) => {
    expect((await request(app)[m](p).set(as(A10)).send({})).status).toBe(200);
    expect((await request(app)[m](p).set(as(SUP10)).send({})).status).toBe(200);
    expect((await request(app)[m](p).set(as(OP10)).send({})).status).toBe(403);
  });
  it.each(GATEWAY_WRITES)('%s %s reaches the handler for SUPER_ADMIN', async (m, p) => {
    expect((await request(app)[m](p).set(as(SA)).send({})).status).toBe(200);
  });
  it.each(GATEWAY_WRITES)('%s %s: ADMIN keeps access, SUPERVISOR and OPERATOR do not', async (m, p) => {
    expect((await request(app)[m](p).set(as(A10)).send({})).status).toBe(200);
    expect((await request(app)[m](p).set(as(SUP10)).send({})).status).toBe(403);
    expect((await request(app)[m](p).set(as(OP10)).send({})).status).toBe(403);
  });
  it('GET /gateways stays open to SUPERVISOR and OPERATOR (ENS/ERS screens list gateways)', async () => {
    for (const t of [A10, SUP10, OP10]) expect((await request(app).get('/gateways').set(as(t))).status).toBe(200);
  });
});

describe('audit log', () => {
  const audit = express();
  beforeEach(() => db.query.mockResolvedValue({ rows: [{ total: 0 }] }));
  it('SUPER_ADMIN and tenant ADMIN only (0e: ADMIN is scoped to its own tenant, see batch2EmergencyFixes.test.js)', async () => {
    audit.use('/audit', (await import('../../routes/v1/audit.js')).default);
    audit.use(errorHandler);
    for (const t of [SUP10, OP10, V10]) expect((await request(audit).get('/audit?audit_tenant_id=10').set(as(t))).status).toBe(403);
    expect((await request(audit).get('/audit')).status).toBe(401);
    expect((await request(audit).get('/audit').set(as(SA))).status).toBe(200);
    expect((await request(audit).get('/audit').set(as(A10))).status).toBe(200);
  });
  it('malformed filters are a 400 before any SQL', async () => {
    db.query.mockClear();
    for (const q of ['action=a%3Bdrop', 'user_id=x', 'from=nope', 'audit_tenant_id=-1']) {
      expect((await request(audit).get(`/audit?${q}`).set(as(SA))).status, q).toBe(400);
    }
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('requireInternalKey (timing-safe)', () => {
  const ik = express();
  ik.get('/x', requireInternalKey, (req, res) => res.json({ ok: true }));
  const saved = process.env.INTERNAL_API_KEY;
  const setKey = (v) => { if (v === undefined) delete process.env.INTERNAL_API_KEY; else process.env.INTERNAL_API_KEY = v; };
  afterEach(() => setKey(saved));
  const KEY = 'unit-test-internal-key-0123456789abcdef';
  it('valid key passes; wrong, shorter, longer or missing key → 401', async () => {
    setKey(KEY);
    expect((await request(ik).get('/x').set('X-Internal-Key', KEY)).status).toBe(200);
    for (const bad of ['wrong', KEY.slice(0, -1), `${KEY}x`]) {
      expect((await request(ik).get('/x').set('X-Internal-Key', bad)).status, bad).toBe(401);
    }
    expect((await request(ik).get('/x')).status).toBe(401);
  });
  it('INTERNAL_API_KEY unset → every key refused (also the text "undefined")', async () => {
    setKey(undefined);
    for (const k of ['undefined', 'anything']) expect((await request(ik).get('/x').set('X-Internal-Key', k)).status).toBe(401);
  });
  it('compares with crypto.timingSafeEqual, not ===/!== (source check)', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../../middleware/rbac.js', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('export function requireInternalKey'));
    expect(fn).toMatch(/keysMatch\(/);
    expect(fn).not.toMatch(/!==\s*process\.env\.INTERNAL_API_KEY/);
    expect(readFileSync(new URL('../../middleware/internalAuth.js', import.meta.url), 'utf8')).toMatch(/timingSafeEqual\(ha, hb\)/);
  });
});
