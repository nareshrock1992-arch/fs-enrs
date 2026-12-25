/**
 * 0-G1 work package 1 — gateway API rights and hygiene
 * (FS-ENGINEERING/feature-briefs/enrs-0g1-implementation-plan.md, WP1).
 *
 *  GW-1  rights: SUPERVISOR / OPERATOR / VIEWER cannot create, update, deploy or delete (D9);
 *        every role of the tenant can still list
 *  GW-2  the password is never returned (list, create, update); password_set says if one is stored (G4b)
 *  GW-3  the gateway name is fixed after create; ENS/ERS references are unchanged (G19)
 *  GW-4  default outbound is per tenant: All Tenants is refused, selected tenant and tenant ADMIN
 *        only clear their own tenant's default (G20)
 *  GW-5  an inactive gateway is not deployed (G16)
 *  GW-6  SUPER_ADMIN All Tenants / selected tenant, tenant ADMIN isolation, invalid ids (GOVERNANCE §8)
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { randomBytes } from 'crypto';
import { tmpdir } from 'os';
import path from 'path';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';

const scratch = mkdtempSync(path.join(tmpdir(), 'gateway-safety-'));
process.env.FS_CONF_DIR      = path.join(scratch, 'conf').replace(/\\/g, '/');
process.env.FS_DIALPLAN_DIR  = path.join(scratch, 'dialplan').replace(/\\/g, '/');
process.env.FS_SCRIPT_DIR    = path.join(scratch, 'scripts').replace(/\\/g, '/');
process.env.FS_SOUND_DIR     = path.join(scratch, 'sounds').replace(/\\/g, '/');
process.env.FS_RECORDING_DIR = path.join(scratch, 'recordings').replace(/\\/g, '/');
// 0-G2: a new trunk password is stored encrypted and needs the key file; a generated test key, never a real one.
writeFileSync(path.join(scratch, 'gateway.key'), randomBytes(32).toString('hex'), { mode: 0o400 });
process.env.GATEWAY_KEY_FILE = path.join(scratch, 'gateway.key');

// The deploy service writes FreeSWITCH files and talks to ESL; WP1 only tests the API in front of it.
const deployGateway = vi.fn(async () => ({ status: 'success' }));
vi.mock('../../services/gatewayDeployment.js', () => ({ deployGateway }));

const { default: request } = await import('supertest');
const { default: bcrypt }  = await import('bcryptjs');
const { default: server }  = await import('../../../server.js');
const { query, pool }      = await import('../../db/pool.js');

const TS = Date.now();
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const userIds = [];
let tenantA, tenantB, orgA, orgB, ensA, ersA;
const tok = {};

async function makeUser(tag, role, tenantId) {
  const email = `gw-${tag}-${TS}@test.local`;
  const hash = await bcrypt.hash('Test1234!', 4);
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
     VALUES ($1,$2,$3,$4,true,'Gateway Safety Test') RETURNING id`,
    [email, hash, role, tenantId]
  );
  userIds.push(u.id);
  const res = await request(server).post('/api/v1/auth/login').send({ email, password: 'Test1234!' });
  return res.body.token;
}

async function makeGateway(tenantId, name, extra = {}) {
  const { rows: [g] } = await query(
    `INSERT INTO sip_gateways (tenant_id, name, host, password, is_default_outbound, is_active)
     VALUES ($1,$2,'10.0.0.5','secret-${TS}',$3,$4) RETURNING id`,
    [tenantId, name, extra.is_default_outbound ?? false, extra.is_active ?? true]
  );
  return g.id;
}
const gwRow = async (id) => (await query(`SELECT * FROM sip_gateways WHERE id = $1`, [id])).rows[0];

beforeAll(async () => {
  const mkTenant = async (tag) => (await query(
    `INSERT INTO tenants (name, code, is_active) VALUES ($1,$2,true) RETURNING id`,
    [`GW-${tag}-${TS}`, `gw-${tag}-${TS}`])).rows[0].id;
  tenantA = await mkTenant('a');
  tenantB = await mkTenant('b');
  ({ rows: [{ id: orgA }] } = await query(`INSERT INTO organizations (name, tenant_id) VALUES ('GW Org A',$1) RETURNING id`, [tenantA]));
  ({ rows: [{ id: orgB }] } = await query(`INSERT INTO organizations (name, tenant_id) VALUES ('GW Org B',$1) RETURNING id`, [tenantB]));

  tok.super      = await makeUser('super', 'SUPER_ADMIN', null);
  tok.adminA     = await makeUser('admin-a', 'ADMIN', tenantA);
  tok.adminB     = await makeUser('admin-b', 'ADMIN', tenantB);
  tok.supervisor = await makeUser('supervisor-a', 'SUPERVISOR', tenantA);
  tok.operator   = await makeUser('operator-a', 'OPERATOR', tenantA);
  tok.viewer     = await makeUser('viewer-a', 'VIEWER', tenantA);
});

afterAll(async () => {
  const tenants = [tenantA, tenantB];
  await query(`DELETE FROM ens_configurations WHERE tenant_id = ANY($1)`, [tenants]).catch(() => {});
  await query(`DELETE FROM ers_configurations WHERE tenant_id = ANY($1)`, [tenants]).catch(() => {});
  await query(`DELETE FROM sip_gateways WHERE tenant_id = ANY($1)`, [tenants]);
  await query(`DELETE FROM users WHERE id = ANY($1)`, [userIds]);
  await query(`DELETE FROM organizations WHERE id IN ($1,$2)`, [orgA, orgB]);
  await query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenants]);
  rmSync(scratch, { recursive: true, force: true });
});

describe('GW-1: only ADMIN and SUPER_ADMIN change gateways (D9)', () => {
  let gw;
  beforeAll(async () => { gw = await makeGateway(tenantA, `gw1_${TS}`); });

  for (const role of ['supervisor', 'operator', 'viewer']) {
    it(`${role}: create, update, deploy and delete are 403; nothing changes`, async () => {
      const before = await gwRow(gw);
      const c = await request(server).post('/api/v1/gateways').set(auth(tok[role]))
        .send({ name: `x_${role}_${TS}`, host: '10.0.0.9' });
      const u = await request(server).put(`/api/v1/gateways/${gw}`).set(auth(tok[role])).send({ host: '10.9.9.9' });
      const d = await request(server).post(`/api/v1/gateways/${gw}/deploy`).set(auth(tok[role]));
      const x = await request(server).delete(`/api/v1/gateways/${gw}`).set(auth(tok[role]));
      expect([c.status, u.status, d.status, x.status]).toEqual([403, 403, 403, 403]);
      const after = await gwRow(gw);
      expect(after.host).toBe(before.host);
      expect(after.deleted_at).toBeNull();
      const n = await query(`SELECT COUNT(*) FROM sip_gateways WHERE name = $1`, [`x_${role}_${TS}`]);
      expect(Number(n.rows[0].count)).toBe(0);
    });

    it(`${role}: can still list its own tenant's gateways`, async () => {
      const res = await request(server).get('/api/v1/gateways').set(auth(tok[role]));
      expect(res.status).toBe(200);
      expect(res.body.gateways.map(g => g.id)).toContain(gw);
      expect(res.body.gateways.every(g => g.tenant_id === tenantA)).toBe(true);
    });
  }

  it('ADMIN can create, update, deploy and delete in its own tenant', async () => {
    const c = await request(server).post('/api/v1/gateways').set(auth(tok.adminA))
      .send({ name: `gw1_admin_${TS}`, host: '10.0.0.7' });
    expect(c.status).toBe(201);
    expect(c.body.tenant_id).toBe(tenantA);
    const u = await request(server).put(`/api/v1/gateways/${c.body.id}`).set(auth(tok.adminA)).send({ host: '10.0.0.8' });
    expect(u.status).toBe(200);
    const d = await request(server).post(`/api/v1/gateways/${c.body.id}/deploy`).set(auth(tok.adminA));
    expect(d.status).toBe(200);
    const x = await request(server).delete(`/api/v1/gateways/${c.body.id}`).set(auth(tok.adminA));
    expect(x.status).toBe(200);                        // D-2: 200 { deleted: true, runtime: null } (never deployed)
    expect(x.body).toMatchObject({ deleted: true, runtime: null });
  });
});

describe('GW-2: the password is never returned (G4b)', () => {
  it('create, update and list carry no password; password_set reflects storage', async () => {
    const c = await request(server).post('/api/v1/gateways').set(auth(tok.adminA))
      .send({ name: `gw2_${TS}`, host: '10.0.0.5', username: 'u1', password: `pw-${TS}` });
    expect(c.status).toBe(201);
    expect(c.body).not.toHaveProperty('password');
    expect(c.body.password_set).toBe(true);
    expect(JSON.stringify(c.body)).not.toContain(`pw-${TS}`);

    const u = await request(server).put(`/api/v1/gateways/${c.body.id}`).set(auth(tok.adminA))
      .send({ password: `pw2-${TS}` });
    expect(u.status).toBe(200);
    expect(u.body).not.toHaveProperty('password');
    expect(JSON.stringify(u.body)).not.toContain(`pw2-${TS}`);
    expect((await gwRow(c.body.id)).password).toBe(`pw2-${TS}`);   // stored, just not returned

    // empty password on edit keeps the stored one (the edit form sends '')
    const keep = await request(server).put(`/api/v1/gateways/${c.body.id}`).set(auth(tok.adminA)).send({ password: '' });
    expect(keep.status).toBe(200);
    expect((await gwRow(c.body.id)).password).toBe(`pw2-${TS}`);

    const l = await request(server).get('/api/v1/gateways').set(auth(tok.adminA));
    const listed = l.body.gateways.find(g => g.id === c.body.id);
    expect(listed).not.toHaveProperty('password');
    expect(listed.password_set).toBe(true);
    expect(JSON.stringify(l.body)).not.toContain(`pw2-${TS}`);
  });

  it('a gateway without a password reports password_set false', async () => {
    const c = await request(server).post('/api/v1/gateways').set(auth(tok.adminA))
      .send({ name: `gw2_nopw_${TS}`, host: '10.0.0.5' });
    expect(c.status).toBe(201);
    expect(c.body.password_set).toBe(false);
  });
});

describe('GW-2b: the SIP password never reaches the backend log (0-G1 F2)', () => {
  it('a duplicate gateway name (database error) is refused without logging the password', async () => {
    const name = `gw2b_${TS}`;
    await makeGateway(tenantA, name);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await request(server).post('/api/v1/gateways').set(auth(tok.adminA))
        .send({ name, host: '10.0.0.66', username: 'trunk-user', password: `LOGGED-PW-${TS}` });
      expect(res.status).toBe(409);
      const logged = spy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(logged).toMatch(/UNHANDLED ERROR/);
      expect(logged).not.toContain(`LOGGED-PW-${TS}`);
      expect(logged).not.toContain('trunk-user');
    } finally { spy.mockRestore(); }
  });
});

describe('GW-3: the gateway name is fixed after create (G19)', () => {
  let gw;
  const name = `gw3_${TS}`;
  beforeAll(async () => {
    gw = await makeGateway(tenantA, name);
    ({ rows: [{ id: ensA }] } = await query(
      `INSERT INTO ens_configurations
         (name, tenant_id, organization_id, is_active, max_concurrent_calls, max_attempts, retry_interval_sec,
          sip_gateway, gateway_override)
       VALUES ($1,$2,$3,true,5,1,30,$4,$4) RETURNING id`,
      [`GW3 ENS ${TS}`, tenantA, orgA, name]));
    ({ rows: [{ id: ersA }] } = await query(
      `INSERT INTO ers_configurations (name, organization_id, tenant_id, is_active, sip_gateway_id, gateway_override)
       VALUES ($1,$2,$3,true,$4,$5) RETURNING id`,
      [`GW3 ERS ${TS}`, orgA, tenantA, gw, name]));
  });

  const refs = async () => ({
    ens: (await query(`SELECT sip_gateway, gateway_override FROM ens_configurations WHERE id = $1`, [ensA])).rows[0],
    ers: (await query(`SELECT sip_gateway_id, gateway_override FROM ers_configurations WHERE id = $1`, [ersA])).rows[0],
  });

  for (const who of ['adminA', 'super']) {
    it(`${who}: a different name is refused with 400 GATEWAY_NAME_IMMUTABLE; nothing changes`, async () => {
      const before = await gwRow(gw);
      const refsBefore = await refs();
      const res = await request(server).put(`/api/v1/gateways/${gw}`).set(auth(tok[who]))
        .send({ name: `renamed_${TS}`, host: '10.1.1.1' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('GATEWAY_NAME_IMMUTABLE');
      const after = await gwRow(gw);
      expect(after.name).toBe(name);
      expect(after.host).toBe(before.host);           // the whole update is refused, not partly applied
      expect(await refs()).toEqual(refsBefore);
      expect(refsBefore.ens).toEqual({ sip_gateway: name, gateway_override: name });
      expect(refsBefore.ers).toEqual({ sip_gateway_id: gw, gateway_override: name });
    });
  }

  it('sending the same name (as the edit form does) is accepted', async () => {
    const res = await request(server).put(`/api/v1/gateways/${gw}`).set(auth(tok.adminA))
      .send({ name, host: '10.0.0.6' });
    expect(res.status).toBe(200);
    expect(res.body.name).toBe(name);
    expect((await gwRow(gw)).host).toBe('10.0.0.6');
  });
});

describe('GW-4: default outbound gateway is per tenant (G20)', () => {
  let a1, a2, b1;
  beforeAll(async () => {
    a1 = await makeGateway(tenantA, `gw4_a1_${TS}`, { is_default_outbound: true });
    a2 = await makeGateway(tenantA, `gw4_a2_${TS}`);
    b1 = await makeGateway(tenantB, `gw4_b1_${TS}`, { is_default_outbound: true });
  });
  const defaults = async () => Object.fromEntries((await query(
    `SELECT id, is_default_outbound FROM sip_gateways WHERE id = ANY($1)`, [[a1, a2, b1]])).rows
    .map(r => [r.id, r.is_default_outbound]));

  it('SUPER_ADMIN in All Tenants: refused with 400 TENANT_REQUIRED_FOR_DEFAULT; no default changes', async () => {
    const res = await request(server).put(`/api/v1/gateways/${a2}`).set(auth(tok.super)).send({ is_default_outbound: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TENANT_REQUIRED_FOR_DEFAULT');
    expect(await defaults()).toEqual({ [a1]: true, [a2]: false, [b1]: true });
  });

  it('SUPER_ADMIN in All Tenants may still change other fields', async () => {
    const res = await request(server).put(`/api/v1/gateways/${a2}`).set(auth(tok.super)).send({ host: '10.0.0.44' });
    expect(res.status).toBe(200);
    expect((await gwRow(a2)).host).toBe('10.0.0.44');
  });

  it('SUPER_ADMIN in All Tenants saving the real edit form of a current default (flag re-sent) is accepted', async () => {
    // exactly what TelephonyGateways.jsx sends on save: the whole form, incl. the unchanged flag
    const form = { name: `gw4_a1_${TS}`, type: 'generic_sip', host: '10.0.0.45', port: 5060, sip_domain: null,
      username: '', password: '', register: true, caller_id_in_from: false, is_default_outbound: true, is_active: true };
    const res = await request(server).put(`/api/v1/gateways/${a1}`).set(auth(tok.super)).send(form);
    expect(res.status).toBe(200);
    expect((await gwRow(a1)).host).toBe('10.0.0.45');
    expect(await defaults()).toEqual({ [a1]: true, [a2]: false, [b1]: true });
  });

  it('SUPER_ADMIN with tenant A selected: A\'s default moves, tenant B\'s default is untouched', async () => {
    const res = await request(server).put(`/api/v1/gateways/${a2}?tenant_id=${tenantA}`).set(auth(tok.super))
      .send({ is_default_outbound: true });
    expect(res.status).toBe(200);
    expect(await defaults()).toEqual({ [a1]: false, [a2]: true, [b1]: true });
  });

  it('SUPER_ADMIN with tenant B selected cannot reach tenant A\'s gateway (404)', async () => {
    const res = await request(server).put(`/api/v1/gateways/${a1}?tenant_id=${tenantB}`).set(auth(tok.super))
      .send({ is_default_outbound: true });
    expect(res.status).toBe(404);
    expect(await defaults()).toEqual({ [a1]: false, [a2]: true, [b1]: true });
  });

  it('tenant ADMIN: moves its own default only; tenant B unchanged', async () => {
    const res = await request(server).put(`/api/v1/gateways/${a1}`).set(auth(tok.adminA)).send({ is_default_outbound: true });
    expect(res.status).toBe(200);
    expect(await defaults()).toEqual({ [a1]: true, [a2]: false, [b1]: true });
  });

  it('tenant ADMIN with a forged tenant_id still acts only in its own tenant', async () => {
    const res = await request(server).put(`/api/v1/gateways/${a2}`).set(auth(tok.adminA))
      .send({ is_default_outbound: true, tenant_id: tenantB });
    expect(res.status).toBe(200);
    expect(await defaults()).toEqual({ [a1]: false, [a2]: true, [b1]: true });
  });

  it('two parallel "make default" requests in one tenant leave exactly one default', async () => {
    for (let i = 0; i < 10; i++) {      // repeated: a lock-order deadlock shows up as a 500
      const [r1, r2] = await Promise.all([
        request(server).put(`/api/v1/gateways/${a1}`).set(auth(tok.adminA)).send({ is_default_outbound: true }),
        request(server).put(`/api/v1/gateways/${a2}`).set(auth(tok.adminA)).send({ is_default_outbound: true }),
      ]);
      expect([r1.status, r2.status], `round ${i}`).toEqual([200, 200]);
      const d = await defaults();
      expect([d[a1], d[a2]].filter(Boolean), `round ${i}`).toHaveLength(1);
      expect(d[b1]).toBe(true);
    }
    // put the state back to what the next test expects
    await request(server).put(`/api/v1/gateways/${a2}`).set(auth(tok.adminA)).send({ is_default_outbound: true });
  });

  it('parallel creates of default gateways in a tenant with no gateways leave exactly one default', async () => {
    const t = (await query(`INSERT INTO tenants (name, code, is_active) VALUES ($1,$2,true) RETURNING id`,
      [`GW-empty-${TS}`, `gw-empty-${TS}`])).rows[0].id;
    try {
      const res = await Promise.all([1, 2, 3].map(i => request(server).post('/api/v1/gateways').set(auth(tok.super))
        .send({ name: `gw4_first${i}_${TS}`, host: '10.0.0.5', is_default_outbound: true, tenant_id: t })));
      expect(res.map(r => r.status)).toEqual([201, 201, 201]);
      const n = await query(`SELECT COUNT(*) FROM sip_gateways WHERE tenant_id = $1 AND is_default_outbound AND deleted_at IS NULL`, [t]);
      expect(Number(n.rows[0].count)).toBe(1);
    } finally {
      await query(`DELETE FROM sip_gateways WHERE tenant_id = $1`, [t]);
      await query(`DELETE FROM tenants WHERE id = $1`, [t]);
    }
  });

  it('create with default in tenant B (SUPER_ADMIN, explicit tenant) leaves tenant A unchanged', async () => {
    const res = await request(server).post('/api/v1/gateways').set(auth(tok.super))
      .send({ name: `gw4_b2_${TS}`, host: '10.0.0.5', is_default_outbound: true, tenant_id: tenantB });
    expect(res.status).toBe(201);
    expect(res.body.tenant_id).toBe(tenantB);
    expect(await defaults()).toEqual({ [a1]: false, [a2]: true, [b1]: false });
  });
});

describe('GW-4b: a stale edit form never undoes another admin\'s default (G20)', () => {
  let t, c1, c2;
  beforeAll(async () => {
    t = (await query(`INSERT INTO tenants (name, code, is_active) VALUES ($1,$2,true) RETURNING id`,
      [`GW-stale-${TS}`, `gw-stale-${TS}`])).rows[0].id;
    c1 = await makeGateway(t, `gw4b_c1_${TS}`, { is_default_outbound: true });
    c2 = await makeGateway(t, `gw4b_c2_${TS}`);
  });
  afterAll(async () => {
    await query(`DELETE FROM sip_gateways WHERE tenant_id = $1`, [t]);
    await query(`DELETE FROM tenants WHERE id = $1`, [t]);
  });
  const defaults = async () => Object.fromEntries((await query(
    `SELECT id, is_default_outbound FROM sip_gateways WHERE id = ANY($1)`, [[c1, c2]])).rows
    .map(r => [r.id, r.is_default_outbound]));
  const editForm = (name, host, isDefault) => ({ name, type: 'generic_sip', host, port: 5060, sip_domain: null,
    username: '', password: '', register: true, caller_id_in_from: false, is_default_outbound: isDefault, is_active: true });

  it('the form (as the screen now sends it) leaves out an unchanged flag; another admin\'s new default stays', async () => {
    // admin X opens c2 (not default) ...; meanwhile SUPER_ADMIN makes c2 the default
    const y = await request(server).put(`/api/v1/gateways/${c2}?tenant_id=${t}`).set(auth(tok.super)).send({ is_default_outbound: true });
    expect(y.status).toBe(200);
    // ... X saves a host change; the unchanged flag is not sent (gatewayPayload)
    const { is_default_outbound, ...formWithoutFlag } = editForm(`gw4b_c2_${TS}`, '10.0.0.77', false);
    expect(is_default_outbound).toBe(false);
    const x = await request(server).put(`/api/v1/gateways/${c2}?tenant_id=${t}`).set(auth(tok.super)).send(formWithoutFlag);
    expect(x.status).toBe(200);
    expect(await defaults()).toEqual({ [c1]: false, [c2]: true });
  });

  it('an old-style form that re-sends "false" for a gateway that is not the default changes nothing', async () => {
    const res = await request(server).put(`/api/v1/gateways/${c1}?tenant_id=${t}`).set(auth(tok.super))
      .send(editForm(`gw4b_c1_${TS}`, '10.0.0.78', false));
    expect(res.status).toBe(200);
    expect(await defaults()).toEqual({ [c1]: false, [c2]: true });
  });

  it('switching the current default off on purpose still works', async () => {
    const res = await request(server).put(`/api/v1/gateways/${c2}?tenant_id=${t}`).set(auth(tok.super))
      .send({ is_default_outbound: false });
    expect(res.status).toBe(200);
    expect(res.body.is_default_outbound).toBe(false);
    expect(await defaults()).toEqual({ [c1]: false, [c2]: false });
  });
});

describe('GW-4c: a "false" racing another admin\'s "make default" keeps the new default (G20)', () => {
  let t, d1, d2;
  beforeAll(async () => {
    t = (await query(`INSERT INTO tenants (name, code, is_active) VALUES ($1,$2,true) RETURNING id`,
      [`GW-race-${TS}`, `gw-race-${TS}`])).rows[0].id;
    d1 = await makeGateway(t, `gw4c_d1_${TS}`, { is_default_outbound: true });
    d2 = await makeGateway(t, `gw4c_d2_${TS}`);
  });
  afterAll(async () => {
    await query(`DELETE FROM sip_gateways WHERE tenant_id = $1`, [t]);
    await query(`DELETE FROM tenants WHERE id = $1`, [t]);
  });

  it('the request reads "not default", waits on the row lock, the other admin commits d2 as default → d2 stays default', async () => {
    const other = await pool.connect();   // "admin Y", holding d2's row lock
    let xDone = null;
    try {
      await other.query('BEGIN');
      await other.query(`SELECT id FROM sip_gateways WHERE id = $1 FOR UPDATE`, [d2]);

      // "admin X": an old-style edit form that re-sends false for d2 (it was not the default when opened)
      const pending = request(server).put(`/api/v1/gateways/${d2}?tenant_id=${t}`).set(auth(tok.super))
        .send({ name: `gw4c_d2_${TS}`, host: '10.0.0.91', is_default_outbound: false });
      xDone = pending.then(r => r);   // starts the request

      // wait until X's transaction is blocked on d2's row lock (its first, unlocked read is done)
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        const { rows: [w] } = await query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FROM sip_gateways WHERE id = $1 AND deleted_at IS NULL FOR UPDATE%'`);
        waiting = w.n > 0;
        if (!waiting) await new Promise(r => setTimeout(r, 50));
      }
      expect(waiting, 'request should be waiting on the row lock').toBe(true);

      // Y makes d2 the default and commits while X waits
      await other.query(`UPDATE sip_gateways SET is_default_outbound = (id = $2) WHERE tenant_id = $1`, [t, d2]);
      await other.query('COMMIT');

      const x = await xDone;
      expect(x.status).toBe(200);
      expect(x.body.host).toBe('10.0.0.91');
      const { rows } = await query(`SELECT id, is_default_outbound FROM sip_gateways WHERE id = ANY($1)`, [[d1, d2]]);
      expect(Object.fromEntries(rows.map(r => [r.id, r.is_default_outbound]))).toEqual({ [d1]: false, [d2]: true });
    } finally {
      await other.query('ROLLBACK').catch(() => {});
      other.release();
      // never leave the request running into the next test or afterAll's cleanup
      if (xDone) await xDone.catch(() => {});
    }
  });
});

describe('GW-7: a partial update keeps the SIP domain (0-G1 F5, G21)', () => {
  let g;
  beforeAll(async () => {
    g = await makeGateway(tenantA, `gw7_${TS}`);
    await query(`UPDATE sip_gateways SET sip_domain = 'sip.keep.example' WHERE id = $1`, [g]);
  });
  it('an update without sip_domain keeps the stored domain', async () => {
    const res = await request(server).put(`/api/v1/gateways/${g}`).set(auth(tok.adminA)).send({ host: '10.0.0.70' });
    expect(res.status).toBe(200);
    expect(res.body.sip_domain).toBe('sip.keep.example');
    expect((await gwRow(g)).host).toBe('10.0.0.70');
  });
  it('a new sip_domain replaces it', async () => {
    const res = await request(server).put(`/api/v1/gateways/${g}`).set(auth(tok.adminA)).send({ sip_domain: 'sip.new.example' });
    expect(res.status).toBe(200);
    expect((await gwRow(g)).sip_domain).toBe('sip.new.example');
  });
  it('an empty or null sip_domain clears it (the edit form sends "" or null for an empty box)', async () => {
    expect((await request(server).put(`/api/v1/gateways/${g}`).set(auth(tok.adminA)).send({ sip_domain: '' })).status).toBe(200);
    expect((await gwRow(g)).sip_domain).toBeNull();
    await query(`UPDATE sip_gateways SET sip_domain = 'x.example' WHERE id = $1`, [g]);
    expect((await request(server).put(`/api/v1/gateways/${g}`).set(auth(tok.adminA)).send({ sip_domain: null })).status).toBe(200);
    expect((await gwRow(g)).sip_domain).toBeNull();
  });
});

describe('GW-5: an inactive gateway is not deployed (G16)', () => {
  it('returns 409 GATEWAY_INACTIVE and never calls the deploy service', async () => {
    const gw = await makeGateway(tenantA, `gw5_${TS}`, { is_active: false });
    deployGateway.mockClear();
    const res = await request(server).post(`/api/v1/gateways/${gw}/deploy`).set(auth(tok.adminA));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('GATEWAY_INACTIVE');
    expect(deployGateway).not.toHaveBeenCalled();
  });
});

describe('GW-6: SUPER_ADMIN modes, tenant isolation and invalid ids (GOVERNANCE §8)', () => {
  let a, b;
  beforeAll(async () => {
    a = await makeGateway(tenantA, `gw6_a_${TS}`);
    b = await makeGateway(tenantB, `gw6_b_${TS}`);
  });

  it('SUPER_ADMIN All Tenants lists both tenants; selected tenant lists only that tenant', async () => {
    const all = await request(server).get('/api/v1/gateways').set(auth(tok.super));
    expect(all.status).toBe(200);
    const ids = all.body.gateways.map(g => g.id);
    expect(ids).toEqual(expect.arrayContaining([a, b]));
    const sel = await request(server).get(`/api/v1/gateways?tenant_id=${tenantA}`).set(auth(tok.super));
    expect(sel.body.gateways.map(g => g.id)).toContain(a);
    expect(sel.body.gateways.map(g => g.id)).not.toContain(b);
  });

  it('SUPER_ADMIN All Tenants updates and deploys gateways of both tenants', async () => {
    for (const id of [a, b]) {
      const u = await request(server).put(`/api/v1/gateways/${id}`).set(auth(tok.super)).send({ port: 5070 });
      expect(u.status).toBe(200);
      const d = await request(server).post(`/api/v1/gateways/${id}/deploy`).set(auth(tok.super));
      expect(d.status).toBe(200);
    }
  });

  it('SUPER_ADMIN create without a target tenant is 400; with an unknown tenant is 400', async () => {
    const none = await request(server).post('/api/v1/gateways').set(auth(tok.super)).send({ name: `gw6_none_${TS}`, host: '10.0.0.5' });
    expect(none.status).toBe(400);
    const unknown = await request(server).post('/api/v1/gateways').set(auth(tok.super))
      .send({ name: `gw6_unknown_${TS}`, host: '10.0.0.5', tenant_id: 999999999 });
    expect(unknown.status).toBe(400);
  });

  it('tenant ADMIN A cannot see, change, deploy or delete tenant B\'s gateway (404)', async () => {
    const l = await request(server).get(`/api/v1/gateways?tenant_id=${tenantB}`).set(auth(tok.adminA));
    expect(l.body.gateways.map(g => g.id)).not.toContain(b);
    const u = await request(server).put(`/api/v1/gateways/${b}`).set(auth(tok.adminA)).send({ host: '10.6.6.6' });
    const d = await request(server).post(`/api/v1/gateways/${b}/deploy`).set(auth(tok.adminA));
    const x = await request(server).delete(`/api/v1/gateways/${b}`).set(auth(tok.adminA));
    expect([u.status, d.status, x.status]).toEqual([404, 404, 404]);
    const row = await gwRow(b);
    expect(row.host).toBe('10.0.0.5');
    expect(row.deleted_at).toBeNull();
  });

  it('tenant ADMIN create with a forged tenant_id lands in its own tenant', async () => {
    const res = await request(server).post('/api/v1/gateways').set(auth(tok.adminA))
      .send({ name: `gw6_forged_${TS}`, host: '10.0.0.5', tenant_id: tenantB });
    expect(res.status).toBe(201);
    expect(res.body.tenant_id).toBe(tenantA);
  });

  it('unknown ids are 404 and malformed tenant_id is 400 for SUPER_ADMIN', async () => {
    const u = await request(server).put('/api/v1/gateways/999999999').set(auth(tok.super)).send({ host: '10.0.0.1' });
    expect(u.status).toBe(404);
    const bad = await request(server).get('/api/v1/gateways?tenant_id=abc').set(auth(tok.super));
    expect(bad.status).toBe(400);
  });
});
