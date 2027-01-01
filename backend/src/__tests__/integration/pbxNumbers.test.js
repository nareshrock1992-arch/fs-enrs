/**
 * PBX REL-1 — Numbers API against the REAL database and the REAL app (server.js); FreeSWITCH is a fake that answers
 * the inspector's read commands. Brief: FS-ENGINEERING/feature-briefs/pbx-rel1-numbers-test-a-number.md.
 *
 * Covers: AC1 (registry rows with destination names, inactive rows), AC2 (server-only numbers for Super Admin only),
 * AC3 (explanations), AC4 (tenant isolation with two tenants, also with a forged tenant_id), AC5 (only allow-listed
 * read commands reach FreeSWITCH; no database row changes), AC6 (FreeSWITCH down → platform rows + a plain notice),
 * roles, validation.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';

const fs = vi.hoisted(() => ({ answers: {}, down: false, sent: [] }));
vi.mock('../../services/eslService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  eslCommand: vi.fn(async (cmd) => {
    fs.sent.push(cmd);
    if (fs.down) throw new Error('ESL not connected');
    return fs.answers[cmd] ?? '';
  }),
}));

const { default: server } = await import('../../../server.js');
const { query } = await import('../../db/pool.js');
const { assertAllowedCommand } = await import('../../../platform/configuration/inspector/DialplanInspector.js');
const { explainLimiter } = await import('../../routes/v1/pbx.js');
const { loginLimiter } = await import('../../routes/v1/auth.js');
const { inspectSafely } = await import('../../controllers/pbxNumbersController.js');

const TS = Date.now();
const SUFFIX = String(TS).slice(-6);
const N = {
  a1: `71${SUFFIX}1`, a2: `71${SUFFIX}2`, aOff: `71${SUFFIX}3`, b1: `72${SUFFIX}1`, server: `+96611${SUFFIX}9`,
  aCross: `71${SUFFIX}4`, aDeleted: `71${SUFFIX}5`,
};
const PW = 'Pbx!Numbers1';
const users = [];
let tenantA, tenantB, orgA, orgB, flowA, flowAUuid, ensA, ersB;

const mail = (n) => `pbx-${n}-${TS}@test.local`;
async function makeUser(name, role, tenantId) {
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name) VALUES ($1,$2,$3,$4,true,$5) RETURNING id`,
    [mail(name), await bcrypt.hash(PW, 4), role, tenantId, `PBX ${name}`]);
  users.push(u.id);
}
const tokens = {};
async function token(name) {
  if (tokens[name]) return tokens[name];
  const res = await request(server).post('/api/v1/auth/login').send({ email: mail(name), password: PW });
  expect(res.status).toBe(200);
  return (tokens[name] = res.body.token);
}
const list = async (name, qs = '') => request(server).get(`/api/v1/pbx/numbers${qs}`).set('Authorization', `Bearer ${await token(name)}`);
const explain = async (name, body, qs = '') =>
  request(server).post(`/api/v1/pbx/numbers/explain${qs}`).set('Authorization', `Bearer ${await token(name)}`).send(body);
const numbersOf = (res) => res.body.items.map((i) => i.number);
const snapshot = async () => (await query(
  `SELECT id, updated_at, is_active, deleted_at FROM emergency_numbers WHERE number = ANY($1::text[]) ORDER BY id`, [Object.values(N)])).rows;

function dialplan() {
  const ivr = (n, uuid) => `<extension name="enrs_ivr_${n}" continue="false"><condition field="destination_number" expression="^${n}$">` +
    `<action application="set" data="enrs_flow_uuid=${uuid}"/><action application="lua" data="ivr_executor.lua"/></condition></extension>`;
  const server = `<extension name="old_fax"><condition field="destination_number" expression="^\\${N.server}$">` +
    '<action application="bridge" data="{sip_auth_password=zz-secret-pw}sofia/gateway/carrier/2999"/></condition></extension>';
  const a2rule = `<extension name="zz_a2"><condition field="destination_number" expression="^${N.a2}$"><action application="playback" data="x.wav"/></condition></extension>`;
  return `<document><section name="dialplan"><context name="default">${ivr(N.a1, flowAUuid)}${server}${a2rule}</context></section></document>`;
}

beforeAll(async () => {
  ({ rows: [{ id: tenantA }] } = await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`ZZ PBX A ${TS}`, `pbxa-${TS}`]));
  ({ rows: [{ id: tenantB }] } = await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`ZZ PBX B ${TS}`, `pbxb-${TS}`]));
  ({ rows: [{ id: orgA }] } = await query(`INSERT INTO organizations (tenant_id, name) VALUES ($1,'ZZ Org A') RETURNING id`, [tenantA]));
  ({ rows: [{ id: orgB }] } = await query(`INSERT INTO organizations (tenant_id, name) VALUES ($1,'ZZ Org B') RETURNING id`, [tenantB]));
  ({ rows: [{ id: flowA, flow_uuid: flowAUuid }] } = await query(
    `INSERT INTO ivr_flows (tenant_id, organization_id, name, graph) VALUES ($1,$2,'ZZ Main IVR','{}') RETURNING id, flow_uuid`, [tenantA, orgA]));
  await query(`INSERT INTO ivr_flow_versions (ivr_flow_id, version_number, graph) VALUES ($1,1,'{}'),($1,2,'{}')`, [flowA]);
  ({ rows: [{ id: ensA }] } = await query(
    `INSERT INTO ens_configurations (tenant_id, organization_id, name, pin) VALUES ($1,$2,'ZZ Fire broadcast','4821') RETURNING id`, [tenantA, orgA]));
  ({ rows: [{ id: ersB }] } = await query(
    `INSERT INTO ers_configurations (tenant_id, organization_id, name) VALUES ($1,$2,'ZZ B response') RETURNING id`, [tenantB, orgB]));
  await query(
    `INSERT INTO emergency_numbers (tenant_id, number, type, ivr_flow_id, ens_configuration_id, ers_configuration_id, description, is_active) VALUES
       ($1,$3,'IVR',$6,NULL,NULL,'ZZ reception',true),
       ($1,$4,'ENS',NULL,$7,NULL,'ZZ fire line',true),
       ($1,$5,'ENS',NULL,$7,NULL,'ZZ old line',false),
       ($2,$8,'ERS',NULL,NULL,$9,'ZZ B emergency',true),
       ($1,$10,'ERS',NULL,NULL,$9,'ZZ points at B',true)`,
    [tenantA, tenantB, N.a1, N.a2, N.aOff, flowA, ensA, N.b1, ersB, N.aCross]);
  await query(`INSERT INTO emergency_numbers (tenant_id, number, type, ens_configuration_id, description, is_active, deleted_at)
               VALUES ($1,$2,'ENS',$3,'ZZ deleted',true,now())`, [tenantA, N.aDeleted, ensA]);
  await makeUser('sa', 'SUPER_ADMIN', null);
  await makeUser('admin-a', 'ADMIN', tenantA);
  await makeUser('admin-b', 'ADMIN', tenantB);
  await makeUser('op-a', 'OPERATOR', tenantA);
  await makeUser('sup-a', 'SUPERVISOR', tenantA);
});

afterAll(async () => {
  await query(`DELETE FROM emergency_numbers WHERE number = ANY($1::text[])`, [Object.values(N)]);
  await query(`DELETE FROM audit_logs WHERE user_id = ANY($1::int[])`, [users]);
  await query(`DELETE FROM users WHERE id = ANY($1::int[])`, [users]);
  await query(`DELETE FROM ivr_flows WHERE id = $1`, [flowA]);
  await query(`DELETE FROM ens_configurations WHERE id = $1`, [ensA]);
  await query(`DELETE FROM ers_configurations WHERE id = $1`, [ersB]);
  await query(`DELETE FROM organizations WHERE id = ANY($1::int[])`, [[orgA, orgB]]);
  await query(`DELETE FROM tenants WHERE id = ANY($1::int[])`, [[tenantA, tenantB]]);
});

beforeEach(async () => {
  fs.down = false;
  fs.sent = [];
  fs.answers = {
    'xml_locate dialplan': dialplan(),
    'sofia xmlstatus': '<profiles></profiles>',
    'xml_locate directory': '<document><variable name="user_context" value="default"/></document>',
    'module_exists mod_xml_curl': 'false',
    'module_exists mod_xml_ldap': 'false',
    'module_exists mod_xml_scgi': 'false',
    'module_exists mod_xml_radius': 'false',
    'xml_locate configuration configuration name lua.conf': "can't find anything",
  };
  for (const key of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) await loginLimiter.resetKey(key);
  for (const id of users) await explainLimiter.resetKey(`user:${id}`);
});

describe('GET /pbx/numbers', () => {
  it('ADMIN sees only its own tenant\'s numbers, with destination names and status — also with a forged tenant_id (AC1, AC4)', async () => {
    for (const qs of ['', `?tenant_id=${tenantB}`]) {
      const res = await list('admin-a', qs);
      expect(res.status).toBe(200);
      expect(numbersOf(res).sort()).toEqual([N.a1, N.a2, N.aOff, N.aCross].sort());
      expect(res.body.serverScan).toBeNull();
      expect(res.body.items.every((i) => i.tenant?.id === tenantA && i.managedBy === 'platform')).toBe(true);
    }
    const res = await list('admin-a');
    const by = Object.fromEntries(res.body.items.map((i) => [i.number, i]));
    expect(by[N.a1]).toMatchObject({ label: 'ZZ reception', destination: { kind: 'IVR', name: 'ZZ Main IVR', id: flowA }, status: 'live' });
    expect(by[N.a2]).toMatchObject({ destination: { kind: 'ENS', name: 'ZZ Fire broadcast' }, status: 'live' });
    expect(by[N.aOff].status).toBe('inactive');
    // a row pointing at another tenant's configuration never names it (nor its id); the deleted row is not listed
    expect(by[N.aCross]).toMatchObject({ destination: { kind: 'ERS', name: null, id: null }, status: 'incomplete' });
    expect(JSON.stringify(res.body)).not.toContain('ZZ B response');
    expect(numbersOf(res)).not.toContain(N.aDeleted);
    expect(fs.sent).toEqual([]); // tenant admins never trigger a server scan
    expect(JSON.stringify(res.body)).not.toContain('4821'); // the ENS PIN is never part of it
  });

  it('ADMIN of tenant B never sees tenant A', async () => {
    const res = await list('admin-b');
    expect(numbersOf(res)).toEqual([N.b1]);
    expect(res.body.items[0]).toMatchObject({ destination: { kind: 'ERS', name: 'ZZ B response' } });
  });

  it('SUPER_ADMIN sees every tenant plus server-only numbers (read-only, masked); ?tenant_id narrows (AC2, AC5)', async () => {
    const before = await snapshot();
    const audits = async () => (await query(`SELECT COUNT(*)::int AS n FROM audit_logs`)).rows[0].n;
    await token('sa');                 // signing in writes its own audit row; count after it
    const auditBefore = await audits();
    const res = await list('sa');
    expect(res.status).toBe(200);
    expect(numbersOf(res)).toEqual(expect.arrayContaining([N.a1, N.a2, N.aOff, N.b1, N.server]));
    const srv = res.body.items.find((i) => i.number === N.server);
    expect(srv).toMatchObject({ managedBy: 'server', status: 'read-only', tenant: null, label: 'old_fax', destination: { kind: 'SERVER' } });
    // the platform's own generated entry is not listed as "server-only"
    expect(res.body.items.filter((i) => i.number === N.a1)).toHaveLength(1);
    // the fake reports no SIP profiles, so the inspector marks the scan incomplete — but it did run
    expect(res.body.serverScan).toMatchObject({ complete: false, patterns: 0 });
    expect(res.body.serverScan.unavailable).toBeUndefined();
    expect(res.body.serverScan.reasons.join(' ')).toMatch(/no SIP profiles/);
    expect(JSON.stringify(res.body)).not.toContain('zz-secret-pw');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(fs.sent.length).toBeGreaterThan(0);
    for (const c of fs.sent) expect(() => assertAllowedCommand(c)).not.toThrow();
    expect(await snapshot()).toEqual(before);
    expect(await audits()).toBe(auditBefore);

    expect(res.body.items.filter((i) => i.number === N.a2)).toHaveLength(1);
    const onlyB = await list('sa', `?tenant_id=${tenantB}`);
    expect(numbersOf(onlyB).filter((n) => !n.startsWith('+'))).toEqual([N.b1]);
    expect(numbersOf(onlyB)).not.toContain(N.a2);   // another tenant's number is never a "server-only" row
    expect(numbersOf(onlyB)).not.toContain(N.aDeleted);
    expect((await list('sa', '?tenant_id=abc')).status).toBe(400);
  });

  it('FreeSWITCH down: platform rows still listed, with the scan marked unavailable (AC6)', async () => {
    fs.down = true;
    const res = await list('sa');
    expect(res.status).toBe(200);
    expect(numbersOf(res)).toEqual(expect.arrayContaining([N.a1, N.b1]));
    expect(numbersOf(res)).not.toContain(N.server);
    expect(res.body.serverScan).toMatchObject({ complete: false, unavailable: true, reasons: ['FreeSWITCH is not reachable'] });
  });

  it.each(['op-a', 'sup-a'])('%s → 403', async (name) => {
    expect((await list(name)).status).toBe(403);
    expect((await explain(name, { number: N.a1 })).status).toBe(403);
  });

  it('no token → 401', async () => {
    expect((await request(server).get('/api/v1/pbx/numbers')).status).toBe(401);
  });
});

describe('POST /pbx/numbers/explain', () => {
  it('ADMIN explains its own IVR number: registry → FS-ENRS rule → the IVR with its published version (AC3)', async () => {
    const res = await explain('admin-a', { number: N.a1 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ number: N.a1, found: true, verdict: 'ok', destination: { kind: 'IVR', name: 'ZZ Main IVR' } });
    const steps = res.body.steps.map((s) => s.text).join('\n');
    expect(steps).toMatch(/calls go to IVR “ZZ Main IVR”/);
    expect(steps).toMatch(new RegExp(`rule “enrs_ivr_${N.a1}”.*FS-ENRS created it`));
    expect(steps).toMatch(/published version 2/);
    expect(res.body).not.toHaveProperty('tenant');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('ADMIN: its ENS number answered first by a server rule → "another rule", no rule name; a number with no rule → not routed', async () => {
    const res = await explain('admin-a', { number: N.a2 });
    expect(res.body.verdict).toBe('shadowed');
    expect(JSON.stringify(res.body)).not.toContain('zz_a2');
    expect((await explain('admin-a', { number: N.aCross })).body.verdict).toBe('not_routed');
  });

  it('ADMIN asking about another tenant\'s number, or a server-only one, gets "not set up for your organisation"; FreeSWITCH not asked (AC4)', async () => {
    for (const number of [N.b1, N.server, '99999']) {
      const res = await explain('admin-a', { number, tenant_id: tenantB });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ found: false, verdict: 'not_found', summary: 'This number is not set up for your organisation.', steps: [] });
      expect(JSON.stringify(res.body)).not.toMatch(/ZZ B|ERS|old_fax/);
    }
    expect(fs.sent).toEqual([]);
    const forged = await explain('admin-a', { number: N.b1 }, `?tenant_id=${tenantB}`);
    expect(forged.body).toMatchObject({ found: false, verdict: 'not_found' });
    expect((await explain('admin-a', { number: N.aDeleted })).body).toMatchObject({ found: false, verdict: 'not_found' });
    expect(fs.sent).toEqual([]);
  });

  it('ADMIN explains its number that points at another tenant\'s configuration: no name of it anywhere', async () => {
    const res = await explain('admin-a', { number: N.aCross });
    expect(res.body.destination).toEqual({ kind: 'ERS', id: null, name: null });
    expect(JSON.stringify(res.body)).not.toContain('ZZ B response');
    expect(res.body.notices.join(' ')).toMatch(/no longer exists/);
  });

  it('SUPER_ADMIN explains a server-only number (read-only, masked) and another tenant\'s number with its tenant', async () => {
    const before = await snapshot();
    const srv = await explain('sa', { number: N.server.replace(/(\d{3})/, '$1 ') }); // spaces are formatting only
    expect(srv.body).toMatchObject({ number: N.server, verdict: 'server', found: true });
    expect(JSON.stringify(srv.body)).not.toContain('zz-secret-pw');
    expect(fs.sent.length).toBeGreaterThan(0);
    const b = await explain('sa', { number: N.b1 });
    expect(b.body).toMatchObject({ verdict: 'not_routed', tenant: { id: tenantB } });
    for (const c of fs.sent) expect(() => assertAllowedCommand(c)).not.toThrow();
    expect(await snapshot()).toEqual(before);
  });

  it('FreeSWITCH down: the platform setup is explained, marked as not checked (AC6)', async () => {
    fs.down = true;
    const res = await explain('admin-a', { number: N.a1 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ verdict: 'unchecked', determinate: false });
    expect(res.body.notices[0]).toMatch(/could not be checked right now/);
  });

  it.each([[{}], [{ number: '' }], [{ number: 'abc' }], [{ number: '1;hangup' }], [{ number: '1'.repeat(40) }], [{ number: 12 }]])(
    'invalid input %j → 400', async (body) => {
      expect((await explain('admin-a', body)).status).toBe(400);
    });
});

describe('FreeSWITCH that answers badly', () => {
  it('empty dialplan reply: treated as "not checked", never as "no rule for this number"', async () => {
    fs.answers['xml_locate dialplan'] = '';
    const res = await explain('admin-a', { number: N.a1 });
    expect(res.body).toMatchObject({ verdict: 'unchecked', determinate: false });
    expect(res.body.notices.join(' ')).toMatch(/no readable call rules/);
    const l = await list('sa');
    expect(l.body.serverScan).toMatchObject({ unavailable: true, reasons: ['FreeSWITCH returned no readable call rules'] });
  });

  it('inspectSafely: a hanging inspection times out; a failing one is "not reachable"; neither throws', async () => {
    expect(await inspectSafely(async () => ({ inspect: () => new Promise(() => {}) }), 20))
      .toEqual({ inspection: null, error: 'FreeSWITCH did not answer in time' });
    await new Promise((r) => setTimeout(r, 50));   // the hung one is given up after twice the timeout
    expect(await inspectSafely(async () => { throw new Error('boom'); }, 20))
      .toEqual({ inspection: null, error: 'FreeSWITCH is not reachable' });
  });
});
