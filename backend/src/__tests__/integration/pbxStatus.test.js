/**
 * PBX REL-1 slice 2 — GET /api/v1/pbx/status against the REAL database and app; FreeSWITCH is a fake.
 * Brief: FS-ENGINEERING/feature-briefs/pbx-rel1-slice2-phone-system-status.md.
 *
 * Covers: tenant isolation (two tenants, forged tenant_id), what a tenant admin must never see (addresses, version,
 * profiles, other tenants, server rules, deploy messages, file paths), Super Admin view (all / one tenant, server-only
 * trunks, unmanaged rules), external-PBX trunks that do not register, FreeSWITCH down (DB parts still answer), only
 * allow-listed read commands, no database change, roles.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';

const fs = vi.hoisted(() => ({ answers: {}, down: false, sent: [], fail: [] }));
vi.mock('../../services/eslService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  eslStatus: vi.fn(() => ({ connected: !fs.down, host: '127.0.0.1', port: 8021, reconnect_attempts: 0 })),
  eslCommand: vi.fn(async (cmd) => {
    fs.sent.push(cmd);
    if (fs.down) throw new Error('ESL not connected');
    if (fs.fail.includes(cmd)) throw new Error('timeout');
    return fs.answers[cmd] ?? '';
  }),
}));

const { default: server } = await import('../../../server.js');
const { query } = await import('../../db/pool.js');
const { STATUS_COMMANDS } = await import('../../services/pbx/phoneSystemStatus.js');
const { assertAllowedCommand } = await import('../../../platform/configuration/inspector/DialplanInspector.js');

const TS = Date.now();
const SFX = String(TS).slice(-7);
const GW = { a: `zz_gwa_${SFX}`, aAvaya: `zz_pbxa_${SFX}`, b: `zz_gwb_${SFX}`, stray: `zz_stray_${SFX}`,
  aOld: `zz_olda_${SFX}`, aOff: `zz_offa_${SFX}`, aNew: `zz_newa_${SFX}`, shadow: `zz_shadow_${SFX}` };
const FILE_PATH = `/zz-test/pbx-status-${SFX}/enrs_ivr.xml`;
const PW = 'Pbx!Status1';
const users = [];
let tenantA, tenantB, orgA, orgB, flowA, flowAUuid, flowB, flowBUuid, flowA2;

const mail = (n) => `pbxst-${n}-${TS}@test.local`;
async function makeUser(name, role, tenantId) {
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name) VALUES ($1,$2,$3,$4,true,$5) RETURNING id`,
    [mail(name), await bcrypt.hash(PW, 4), role, tenantId, `ZZ Status ${name}`]);
  users.push(u.id);
}
const tokens = {};
async function token(name) {
  if (tokens[name]) return tokens[name];
  const res = await request(server).post('/api/v1/auth/login').send({ email: mail(name), password: PW });
  expect(res.status).toBe(200);
  return (tokens[name] = res.body.token);
}
const status = async (name, qs = '') => request(server).get(`/api/v1/pbx/status${qs}`).set('Authorization', `Bearer ${await token(name)}`);
const names = (res) => (res.body.trunks.items || []).map((t) => t.name);

const gw = (name, state, extra = '') => `<gateway><name>${name}</name><profile>external</profile><proxy>10.9.9.9</proxy>` +
  `<realm>carrier.example</realm><username>zz-user</username><password>zz-secret-pw</password><state>${state}</state>` +
  `<status>UP</status><pingtime>0</pingtime><pingfreq>0</pingfreq>${extra}</gateway>`;

beforeAll(async () => {
  ({ rows: [{ id: tenantA }] } = await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`ZZ ST A ${TS}`, `sta-${TS}`]));
  ({ rows: [{ id: tenantB }] } = await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`ZZ ST B ${TS}`, `stb-${TS}`]));
  ({ rows: [{ id: orgA }] } = await query(`INSERT INTO organizations (tenant_id, name) VALUES ($1,'ZZ Org A') RETURNING id`, [tenantA]));
  ({ rows: [{ id: orgB }] } = await query(`INSERT INTO organizations (tenant_id, name) VALUES ($1,'ZZ Org B') RETURNING id`, [tenantB]));
  ({ rows: [{ id: flowA, flow_uuid: flowAUuid }] } = await query(
    `INSERT INTO ivr_flows (tenant_id, organization_id, name, graph) VALUES ($1,$2,'ZZ ST Main IVR','{}') RETURNING id, flow_uuid`, [tenantA, orgA]));
  ({ rows: [{ id: flowB, flow_uuid: flowBUuid }] } = await query(
    `INSERT INTO ivr_flows (tenant_id, organization_id, name, graph) VALUES ($1,$2,'ZZ ST B secret IVR','{}') RETURNING id, flow_uuid`, [tenantB, orgB]));
  ({ rows: [{ id: flowA2 }] } = await query(
    `INSERT INTO ivr_flows (tenant_id, organization_id, name, graph) VALUES ($1,$2,'ZZ ST New IVR','{}') RETURNING id`, [tenantA, orgA]));
  // Every version row is a published version (published_at NOT NULL); callers hear the latest one.
  await query(`INSERT INTO ivr_flow_versions (ivr_flow_id, version_number, graph, published_at) VALUES
    ($1,1,'{}',now()),($1,2,'{}',now()),($2,1,'{}',now()),($3,1,'{}',now())`, [flowA, flowB, flowA2]);
  // A: deployed with v1, v2 published since → still "Deployed" (the runtime serves v2). New IVR: published, never
  // deployed. B: v1 deployed, then a failed deploy.
  await query(`INSERT INTO ivr_flow_deployments (flow_uuid, status, version_number, xml_path, deployed_at) VALUES
    ($1,'success',1,'/etc/freeswitch/dialplan/zz.xml',now() - interval '2 hours'),
    ($2,'success',1,NULL,now() - interval '2 hours'),($2,'failed',1,NULL,now() - interval '1 hour')`, [flowAUuid, flowBUuid]);
  await query(
    `INSERT INTO sip_gateways (tenant_id, name, type, host, register, is_active, last_deployed_at, deploy_state, deploy_message) VALUES
       ($1,$3,'generic_sip','10.1.1.1',true,true,now(),'deployed',NULL),
       ($1,$4,'avaya','10.1.1.2',false,true,now(),'deployed','written to /etc/freeswitch/sip_profiles/external/zz.xml'),
       ($2,$5,'cisco','10.2.2.2',true,true,now(),'deployed',NULL),
       ($1,$6,'generic_sip','10.1.1.3',true,true,now(),'deployed',NULL),
       ($1,$7,'generic_sip','10.1.1.4',true,false,now(),'deployed',NULL),
       ($1,$8,'generic_sip','10.1.1.5',true,true,NULL,'never',NULL)`,
    [tenantA, tenantB, GW.a, GW.aAvaya, GW.b, GW.aOld, GW.aOff, GW.aNew]);
  // The Avaya peer's last apply was refused (a deploy outcome the status reports).
  await query(`UPDATE sip_gateways SET deploy_state = 'refused' WHERE name = $1`, [GW.aAvaya]);
  // Removed in the UI, still held on the phone system until released.
  await query(`UPDATE sip_gateways SET deleted_at = now() WHERE name = $1`, [GW.aOld]);
  await query(`INSERT INTO fs_managed_files (module, kind, file_path, state, message) VALUES ('ivr','dialplan',$1,'failed','reloadxml refused: /etc/freeswitch/dialplan/enrs_ivr.xml line 3')`,
    [FILE_PATH]);
  await makeUser('sa', 'SUPER_ADMIN', null);
  await makeUser('admin-a', 'ADMIN', tenantA);
  await makeUser('admin-b', 'ADMIN', tenantB);
  await makeUser('op-a', 'OPERATOR', tenantA);
});

afterAll(async () => {
  await query(`DELETE FROM fs_managed_files WHERE file_path = $1`, [FILE_PATH]);
  await query(`DELETE FROM sip_gateways WHERE name = ANY($1::text[])`, [Object.values(GW)]);
  await query(`DELETE FROM audit_logs WHERE user_id = ANY($1::int[])`, [users]);
  await query(`DELETE FROM users WHERE id = ANY($1::int[])`, [users]);
  await query(`DELETE FROM ivr_flows WHERE id = ANY($1::int[])`, [[flowA, flowB, flowA2]]);
  await query(`DELETE FROM organizations WHERE id = ANY($1::int[])`, [[orgA, orgB]]);
  await query(`DELETE FROM tenants WHERE id = ANY($1::int[])`, [[tenantA, tenantB]]);
});

beforeEach(() => {
  fs.down = false;
  fs.sent = [];
  fs.fail = [];
  fs.answers = {
    status: 'UP 0 years, 2 days, 3 hours, 4 minutes, 5 seconds, 0 milliseconds, 0 microseconds\nFreeSWITCH (Version 1.10.12-release 64bit) is ready\n',
    'sofia xmlstatus': '<profiles><profile><name>internal</name><type>profile</type><data>sip:mod_sofia@10.0.0.5:5060</data><state>RUNNING (0)</state></profile>' +
      '<profile><name>external</name><type>profile</type><data>sip:mod_sofia@10.0.0.5:5080</data><state>RUNNING (0)</state></profile></profiles>',
    'sofia xmlstatus gateway': `<gateways>${gw(GW.a, 'REGED')}${gw(GW.aAvaya, 'NOREG')}${gw(GW.b, 'FAIL_WAIT')}${gw(GW.stray, 'REGED')}` +
      `${gw(GW.aOld, 'REGED')}${gw(GW.aOff, 'REGED')}${gw(GW.aNew, 'FAIL_WAIT')}</gateways>`,
    'xml_locate dialplan': '<document><section name="dialplan"><context name="default">' +
      '<extension name="local_ext"><condition field="destination_number" expression="^(10[01][0-9])$"><action application="bridge" data="user/$1"/></condition></extension>' +
      '</context></section></document>',
    'xml_locate directory': '<document><variable name="user_context" value="default"/></document>',
  };
});

describe('tenant admin', () => {
  it('sees only own trunks and IVRs; forged tenant_id ignored', async () => {
    for (const qs of ['', `?tenant_id=${tenantB}`]) {
      const res = await status('admin-a', qs);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toMatch(/no-store/);
      expect(names(res).sort()).toEqual([GW.a, GW.aAvaya, GW.aOld, GW.aOff, GW.aNew].sort());
      expect(res.body.ivr.items.map((i) => i.name).sort()).toEqual(['ZZ ST Main IVR', 'ZZ ST New IVR']);
      expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`${GW.b}|${GW.stray}|ZZ ST B secret IVR|ZZ ST B`));
    }
  });

  it('never sees infrastructure: addresses, version, profiles, server rules, deploy messages, file paths, secrets', async () => {
    const res = await status('admin-a');
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/10\.\d+\.\d+\.\d+|carrier\.example|zz-user|zz-secret-pw|1\.10\.12|internal|external|\/etc\/freeswitch|reloadxml/);
    expect(res.body.unmanaged).toBeUndefined();
    expect(res.body.calling).toEqual({ state: 'ok', text: 'Calling is working.' });
    expect(res.body.trunks.serverOnly).toBeUndefined();
    expect(res.body.trunks.items.every((t) => t.tenant === undefined && t.message === undefined)).toBe(true);
    expect(res.body.ivr.sharedFile).toMatchObject({ state: 'failed', problem: true });
    expect(res.body.ivr.sharedFile.message).toBeUndefined();
    expect(res.body.ivr.sharedFile.at).toBeUndefined();
    expect(res.body.ivr.items.every((i) => i.by === undefined && i.tenant === undefined)).toBe(true);
  });

  it('an external PBX peer that does not register, with the keep-alive off, is "not checked" (not connected, not a problem)', async () => {
    const res = await status('admin-a');
    const avaya = res.body.trunks.items.find((t) => t.name === GW.aAvaya);
    expect(avaya).toMatchObject({ kind: 'Avaya connection', state: 'unchecked' });
    expect(res.body.trunks.up).toBe(res.body.trunks.items.filter((t) => t.state === 'signed_in' || t.state === 'by_address').length);
    expect(res.body.trunks.unchecked).toBeGreaterThanOrEqual(1);
    // its problem is only the refused apply, said in those words
    expect(avaya).toMatchObject({ applied: 'failed', appliedText: 'The last apply was refused', problem: true });
    const a = res.body.trunks.items.find((t) => t.name === GW.a);
    expect(a).toMatchObject({ kind: 'SIP trunk', state: 'signed_in', applied: 'applied', problem: false });
  });

  it('removed-but-held, switched-off-but-running, and never-applied trunks in plain words', async () => {
    const res = await status('admin-a');
    const by = (n) => res.body.trunks.items.find((t) => t.name === n);
    expect(by(GW.aOld)).toMatchObject({ state: 'removing', problem: true });
    expect(by(GW.aOff)).toMatchObject({ state: 'off_running', problem: true });
    // a running gateway of the same name is not this trunk: its state is never shown
    expect(by(GW.aNew)).toMatchObject({ state: 'not_applied', applied: 'never', problem: false });
    expect(res.body.trunks).toMatchObject({ total: 4, up: 1, unchecked: 1 }); // the Avaya peer (keep-alive off) is not counted as connected
  });

  it('attention lists own items only, with links', async () => {
    const res = await status('admin-a');
    const text = res.body.attention.map((a) => a.text).join(' | ');
    expect(text).toMatch(/Avaya connection “zz_pbxa_\d+”: the last apply was refused/);
    expect(text).toMatch(/1 IVR is published but not deployed yet/);
    expect(text).toMatch(/removed, but still running/i);
    expect(text).not.toMatch(GW.b);
    expect(res.body.attention.every((a) => a.link === null || a.link.startsWith('/'))).toBe(true);
  });

  it('IVR: callers hear the latest published version; never deployed and failed deploys are said', async () => {
    const a = (await status('admin-a')).body.ivr.items;
    expect(a.find((i) => i.name === 'ZZ ST Main IVR')).toMatchObject({ state: 'applied', publishedVersion: 2, text: 'Deployed · callers hear version 2' });
    expect(a.find((i) => i.name === 'ZZ ST New IVR')).toMatchObject({ state: 'pending', problem: true });
    const b = (await status('admin-b')).body.ivr;
    expect(b.items[0]).toMatchObject({ state: 'failed', text: 'The last deploy failed' });
    expect(b.failed).toBe(1);
  });

  it('tenant B sees its own failing Cisco trunk', async () => {
    const res = await status('admin-b');
    expect(names(res)).toEqual([GW.b]);
    expect(res.body.trunks.items[0]).toMatchObject({ kind: 'Cisco connection', state: 'not_signed_in', problem: true });
    expect(res.body.attention[0]).toMatchObject({ tone: 'bad', link: '/settings/gateways' });
  });
});

describe('super admin', () => {
  it('sees every tenant, server-only trunks, version, profiles, unmanaged rules and messages', async () => {
    const res = await status('sa');
    expect(res.status).toBe(200);
    expect(res.body.scope).toBe('all');
    expect(names(res)).toEqual(expect.arrayContaining([GW.a, GW.aAvaya, GW.b]));
    expect(res.body.trunks.serverOnly.map((s) => s.name)).toContain(GW.stray);
    expect(res.body.trunks.serverOnly.map((s) => s.name)).not.toContain(GW.a);
    expect(res.body.trunks.serverOnly.map((s) => s.name)).not.toContain(GW.aOld);   // held platform trunk, not server-only
    expect(res.body.ivr.items.find((i) => i.name === 'ZZ ST B secret IVR').tenant).toBe(`ZZ ST B ${TS}`);
    expect(res.body.calling).toMatchObject({ state: 'ok', version: '1.10.12-release', uptimeSec: 2 * 86400 + 3 * 3600 + 4 * 60 + 5 });
    expect(res.body.calling.profiles).toEqual([{ name: 'internal', running: true }, { name: 'external', running: true }]);
    expect(res.body.unmanaged).toMatchObject({ available: true });
    expect(res.body.unmanaged.total).toBeGreaterThanOrEqual(1);
    expect(res.body.trunks.items.find((t) => t.name === GW.aAvaya).message).toMatch(/written to/);
    expect(res.body.trunks.items.find((t) => t.name === GW.b).tenant).toBe(`ZZ ST B ${TS}`);
    expect(JSON.stringify(res.body)).not.toMatch(/zz-secret-pw|zz-user|10\.0\.0\.5/);
  });

  it('?tenant_id narrows the trunks and IVRs; a malformed one is 400', async () => {
    const res = await status('sa', `?tenant_id=${tenantB}`);
    expect(res.body.scope).toBe('tenant');
    expect(names(res)).toEqual([GW.b]);
    expect(res.body.ivr.items.map((i) => i.name)).toEqual(['ZZ ST B secret IVR']);
    // tenant selected: other tenants' platform trunks are still never listed as "outside the platform"
    expect(res.body.trunks.serverOnly.map((s) => s.name)).toEqual([GW.stray]);
    expect((await status('sa', '?tenant_id=abc')).status).toBe(400);
  });
});

describe('safety', () => {
  it('FreeSWITCH down: calling "down", trunks "not checked", IVR and database parts still answer', async () => {
    fs.down = true;
    const res = await status('admin-a');
    expect(res.status).toBe(200);
    expect(res.body.calling.state).toBe('down');
    expect(res.body.trunks).toMatchObject({ available: false });
    // never-applied trunks are "not applied" whatever FreeSWITCH says; every other one is not checked
    expect(res.body.trunks.items.filter((t) => t.name !== GW.aNew).every((t) => t.state === 'unknown')).toBe(true);
    expect(res.body.ivr.items.length).toBe(2);
    expect(res.body.attention[0]).toMatchObject({ tone: 'bad' });
    const sa = await status('sa');
    expect(sa.body.unmanaged.available).toBe(false);
  });

  it('connected but `status` does not answer: not "working"', async () => {
    fs.fail = ['status'];
    const res = await status('admin-a');
    expect(res.body.calling.state).toBe('warn');
    expect(res.body.calling.text).toMatch(/did not answer in time/);
  });

  it('an -ERR gateway reply is "not read", never "every trunk down"', async () => {
    fs.answers['sofia xmlstatus gateway'] = '-ERR command failed';
    const res = await status('admin-a');
    expect(res.body.trunks.available).toBe(false);
    expect(res.body.trunks.items.some((t) => t.state === 'not_running')).toBe(false);
    expect(res.body.attention.map((a) => a.text)).toContain('Trunk states could not be read from the phone system.');
  });

  it('only allow-listed read commands reach FreeSWITCH, and nothing in the database changes', async () => {
    const before = (await query(`SELECT name, updated_at, deploy_state FROM sip_gateways WHERE name = ANY($1::text[]) ORDER BY name`, [Object.values(GW)])).rows;
    const fileBefore = (await query(`SELECT state, updated_at FROM fs_managed_files WHERE file_path = $1`, [FILE_PATH])).rows;
    await token('sa');
    const audits = (await query(`SELECT count(*)::int AS n FROM audit_logs`)).rows[0].n;
    await status('sa');
    await status('admin-a');
    for (const cmd of fs.sent) {
      const ok = STATUS_COMMANDS.includes(cmd) || (() => { try { assertAllowedCommand(cmd); return true; } catch { return false; } })();
      expect(ok, cmd).toBe(true);
    }
    expect(fs.sent).toContain('sofia xmlstatus gateway');
    expect((await query(`SELECT name, updated_at, deploy_state FROM sip_gateways WHERE name = ANY($1::text[]) ORDER BY name`, [Object.values(GW)])).rows).toEqual(before);
    expect((await query(`SELECT state, updated_at FROM fs_managed_files WHERE file_path = $1`, [FILE_PATH])).rows).toEqual(fileBefore);
    expect((await query(`SELECT count(*)::int AS n FROM audit_logs`)).rows[0].n).toBe(audits);
  });

  it('tenant admin requests never ask FreeSWITCH for the dialplan or the profiles', async () => {
    await status('admin-a');
    expect(fs.sent).not.toContain('xml_locate dialplan');
    expect(fs.sent).not.toContain('sofia xmlstatus');
  });

  it('roles: OPERATOR 403, no token 401', async () => {
    expect((await status('op-a')).status).toBe(403);
    expect((await request(server).get('/api/v1/pbx/status')).status).toBe(401);
  });
});
