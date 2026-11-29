// R1 T3/T5 — inspection endpoint (read-only, super-admin only) and ownership info on dialplan reads.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const esl = vi.hoisted(() => ({ eslCommand: vi.fn() }));
vi.mock('../../services/eslService.js', () => esl);
vi.mock('../../services/freeSwitchPathService.js', () => ({ fsPathService: { getScriptDir: () => '/fs/scripts' } }));
vi.mock('../../db/pool.js', () => ({ query: vi.fn(async () => ({ rows: [{ number: '1234' }] })) }));
// Auth: the role comes from a test header (the real middleware verifies a JWT).
vi.mock('../../middleware/auth.js', () => ({
  requireAuth: (req, res, next) => {
    const role = req.get('x-test-role');
    if (!role) return res.status(401).json({ error: 'unauthenticated' });
    req.user = { id: 1, role, tenantId: role === 'SUPER_ADMIN' ? null : 7 };
    next();
  },
}));

const { default: router, loadGeneratedNames } = await import('../../routes/v1/platformConfig.js');
const app = express();
app.use('/api/v1/platform/config', router);
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => res.status(err.status || err.statusCode || 500).json({ error: err.message, code: err.code }));

const SECTION = '<document><section name="dialplan"><context name="default">' +
  '<extension name="eavesdrop"><condition field="destination_number" expression="^779$"><action application="eavesdrop" data="all"/></condition></extension>' +
  '</context></section></document>';
const ANSWERS = {
  'xml_locate dialplan': SECTION,
  'sofia xmlstatus': '<profiles></profiles>',
  'xml_locate directory': '<document><variable name="user_context" value="default"/><param name="password" value="pw-secret"/></document>',
  'module_exists mod_xml_curl': 'false',
  'module_exists mod_xml_ldap': 'false',
  'module_exists mod_xml_scgi': 'false',
  'module_exists mod_xml_radius': 'false',
  'xml_locate configuration configuration name lua.conf': "can't find anything",
};

beforeEach(() => {
  esl.eslCommand.mockReset();
  esl.eslCommand.mockImplementation(async (cmd) => ANSWERS[cmd] ?? '');
});

describe('GET /platform/config/dialplan/inspection', () => {
  it('SUPER_ADMIN gets the inspection; only read commands were sent; no secrets', async () => {
    const r = await request(app).get('/api/v1/platform/config/dialplan/inspection').set('x-test-role', 'SUPER_ADMIN');
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body.findings).toEqual([expect.objectContaining({ severity: 'unsafe', name: 'eavesdrop', applications: ['eavesdrop'] })]);
    expect(esl.eslCommand.mock.calls.map(([c]) => c).sort()).toEqual(
      ['module_exists mod_xml_curl', 'module_exists mod_xml_ldap', 'module_exists mod_xml_radius', 'module_exists mod_xml_scgi',
        'sofia xmlstatus', 'xml_locate configuration configuration name lua.conf', 'xml_locate dialplan', 'xml_locate directory']);
    expect(JSON.stringify(r.body)).not.toContain('pw-secret');
  });

  it.each(['ADMIN', 'SUPERVISOR', 'OPERATOR', 'VIEWER'])('%s → 403, FreeSWITCH not asked', async (role) => {
    const r = await request(app).get('/api/v1/platform/config/dialplan/inspection').set('x-test-role', role);
    expect(r.status).toBe(403);
    expect(esl.eslCommand).not.toHaveBeenCalled();
  });

  it('no sign-in → 401', async () => {
    expect((await request(app).get('/api/v1/platform/config/dialplan/inspection')).status).toBe(401);
  });

  it('generated names come from active bound emergency numbers', async () => {
    const q = vi.fn(async () => ({ rows: [{ number: '1234' }, { number: '5000' }] }));
    expect([...await loadGeneratedNames(q)]).toEqual(['enrs_ivr_1234', 'enrs_ivr_5000']);
    expect(q.mock.calls[0][0]).toMatch(/deleted_at IS NULL AND is_active = true AND ivr_flow_id IS NOT NULL/);
  });
});
