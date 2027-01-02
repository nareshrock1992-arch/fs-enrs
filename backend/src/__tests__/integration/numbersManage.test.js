/**
 * Number Management increment 1: add / edit / switch off / remove numbers through /api/v1/services.
 * Fixes covered: a type change clears the links the new type does not use (the deployment builds an IVR rule for ANY
 * number with an ivr_flow_id), and references are checked against the number's own tenant (also for SUPER_ADMIN in
 * All Tenants mode). Real database (DEV), disposable rows.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';

const { default: server } = await import('../../../server.js');
const { query } = await import('../../db/pool.js');
const { loginLimiter } = await import('../../routes/v1/auth.js');

const TS = Date.now();
const SUFFIX = String(TS).slice(-6);
const N = { a1: `73${SUFFIX}1`, a2: `73${SUFFIX}2`, b1: `74${SUFFIX}1`, new1: `73${SUFFIX}5`, new2: `73${SUFFIX}6`, hist: `73${SUFFIX}7`, ivr: `73${SUFFIX}8`, ivr2: `73${SUFFIX}9`, gone: `75${SUFFIX}1` };
const PW = 'Pbx!Manage1';
const users = [];
let tenantA, tenantB, orgA, orgB, flowA, flowB, ensA, ersA, ersB, idA1, idA2, idB1, flowC, flowCUuid, idIvr;

const mail = (n) => `numman-${n}-${TS}@test.local`;
async function makeUser(name, role, tenantId) {
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name) VALUES ($1,$2,$3,$4,true,$5) RETURNING id`,
    [mail(name), await bcrypt.hash(PW, 4), role, tenantId, `NumMan ${name}`]);
  users.push(u.id);
}
const tokens = {};
async function token(name) {
  if (tokens[name]) return tokens[name];
  const res = await request(server).post('/api/v1/auth/login').send({ email: mail(name), password: PW });
  if (!res.body.token) throw new Error(`login failed for ${name}: ${res.status}`);
  return (tokens[name] = res.body.token);
}
const api = async (name, method, path, body) => {
  const r = request(server)[method](`/api/v1/services${path}`).set('Authorization', `Bearer ${await token(name)}`);
  return body ? r.send(body) : r;
};
// bigint ids (and links) come back as strings from pg: compare them as numbers.
const num = (o) => o && Object.fromEntries(Object.entries(o).map(([k, v]) => [k, /(^id|_id)$/.test(k) && v != null && /^\d+$/.test(String(v)) ? Number(v) : v]));
const rowOf = async (id) => num((await query(`SELECT * FROM emergency_numbers WHERE id = $1`, [id])).rows[0]);

beforeAll(async () => {
  ({ rows: [{ id: tenantA }] } = await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`ZZ NumMan A ${TS}`, `nma-${TS}`]));
  ({ rows: [{ id: tenantB }] } = await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`ZZ NumMan B ${TS}`, `nmb-${TS}`]));
  ({ rows: [{ id: orgA }] } = await query(`INSERT INTO organizations (tenant_id, name) VALUES ($1,'ZZ Org A') RETURNING id`, [tenantA]));
  ({ rows: [{ id: orgB }] } = await query(`INSERT INTO organizations (tenant_id, name) VALUES ($1,'ZZ Org B') RETURNING id`, [tenantB]));
  ({ rows: [{ id: flowA }] } = await query(`INSERT INTO ivr_flows (tenant_id, organization_id, name, graph) VALUES ($1,$2,'ZZ IVR A','{}') RETURNING id`, [tenantA, orgA]));
  ({ rows: [{ id: flowB }] } = await query(`INSERT INTO ivr_flows (tenant_id, organization_id, name, graph) VALUES ($1,$2,'ZZ IVR B','{}') RETURNING id`, [tenantB, orgB]));
  ({ rows: [{ id: ensA }] } = await query(`INSERT INTO ens_configurations (tenant_id, organization_id, name) VALUES ($1,$2,'ZZ ENS A') RETURNING id`, [tenantA, orgA]));
  ({ rows: [{ id: ersA }] } = await query(`INSERT INTO ers_configurations (tenant_id, organization_id, name) VALUES ($1,$2,'ZZ ERS A') RETURNING id`, [tenantA, orgA]));
  ({ rows: [{ id: ersB }] } = await query(`INSERT INTO ers_configurations (tenant_id, organization_id, name) VALUES ($1,$2,'ZZ ERS B') RETURNING id`, [tenantB, orgB]));
  ({ rows: [{ id: idA1 }] } = await query(
    `INSERT INTO emergency_numbers (tenant_id, number, type, ivr_flow_id, is_active) VALUES ($1,$2,'IVR',$3,true) RETURNING id`, [tenantA, N.a1, flowA]));
  ({ rows: [{ id: idA2 }] } = await query(
    `INSERT INTO emergency_numbers (tenant_id, number, type, ens_configuration_id, is_active) VALUES ($1,$2,'ENS',$3,true) RETURNING id`, [tenantA, N.a2, ensA]));
  ({ rows: [{ id: idB1 }] } = await query(
    `INSERT INTO emergency_numbers (tenant_id, number, type, ers_configuration_id, is_active) VALUES ($1,$2,'ERS',$3,true) RETURNING id`, [tenantB, N.b1, ersB]));
  [flowA, flowB, ensA, ersA, ersB] = [flowA, flowB, ensA, ersA, ersB].map(Number);   // bigint ids come back as strings
  await makeUser('sa', 'SUPER_ADMIN', null);
  await makeUser('admin-a', 'ADMIN', tenantA);
  await makeUser('admin-b', 'ADMIN', tenantB);
  await makeUser('op-a', 'OPERATOR', tenantA);
});

afterAll(async () => {
  await query(`DELETE FROM emergency_numbers WHERE number = ANY($1::text[])`, [Object.values(N)]);
  await query(`DELETE FROM audit_logs WHERE user_id = ANY($1::int[])`, [users]);
  await query(`DELETE FROM users WHERE id = ANY($1::int[])`, [users]);
  await query(`DELETE FROM ivr_flows WHERE id = ANY($1::int[])`, [[flowA, flowB, flowC].filter(Boolean)]);
  await query(`DELETE FROM ens_configurations WHERE id = $1`, [ensA]);
  await query(`DELETE FROM ers_configurations WHERE id = ANY($1::int[])`, [[ersA, ersB]]);
  await query(`DELETE FROM organizations WHERE id = ANY($1::int[])`, [[orgA, orgB]]);
  await query(`DELETE FROM tenants WHERE id = ANY($1::int[])`, [[tenantA, tenantB]]);
});

beforeEach(async () => {
  for (const key of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) await loginLimiter.resetKey(key);
});

describe('add', () => {
  it('tenant admin adds a number to an own IVR; the tenant comes from the token, not the body', async () => {
    const res = await api('admin-a', 'post', '', { number: N.new1, type: 'IVR', ivr_flow_id: flowA, description: 'ZZ new', tenant_id: tenantB });
    expect(res.status).toBe(201);
    expect(num(res.body)).toMatchObject({ number: N.new1, tenant_id: tenantA, ivr_flow_id: flowA, is_active: true });
  });

  it('refuses another tenant\'s IVR, a duplicate number, a bad number and non-admins', async () => {
    expect((await api('admin-a', 'post', '', { number: N.new2, type: 'IVR', ivr_flow_id: flowB })).status).toBe(403);
    expect((await api('admin-a', 'post', '', { number: N.new1, type: 'IVR', ivr_flow_id: flowA })).status).toBe(409);
    expect((await api('admin-a', 'post', '', { number: '12$34', type: 'IVR', ivr_flow_id: flowA })).status).toBe(400);
    expect((await api('op-a', 'post', '', { number: N.new2, type: 'IVR', ivr_flow_id: flowA })).status).toBe(403);
  });

  it('Super Admin must choose the tenant; the destination must belong to it', async () => {
    expect((await api('sa', 'post', '', { number: N.new2, type: 'ERS', ers_configuration_id: ersA })).status).toBe(400);
    expect((await api('sa', 'post', '', { number: N.new2, type: 'ERS', ers_configuration_id: ersB, tenant_id: tenantA })).status).toBe(403);
    const ok = await api('sa', 'post', '', { number: N.new2, type: 'ERS', ers_configuration_id: ersA, tenant_id: tenantA });
    expect(ok.status).toBe(201);
    expect(num(ok.body).tenant_id).toBe(tenantA);
  });
});

describe('edit: destination change', () => {
  it('IVR → ENS clears the IVR link (else the next deploy would keep routing the number to the old IVR)', async () => {
    const res = await api('admin-a', 'put', `/${idA1}`, { type: 'ENS', ens_configuration_id: ensA });
    expect(res.status).toBe(200);
    expect(num(res.body)).toMatchObject({ type: 'ENS', ens_configuration_id: ensA, ivr_flow_id: null, ers_configuration_id: null });
    const back = await api('admin-a', 'put', `/${idA1}`, { type: 'IVR', ivr_flow_id: flowA });
    expect(num(back.body)).toMatchObject({ type: 'IVR', ivr_flow_id: flowA, ens_configuration_id: null });
  });

  it('editing only the label or the on/off switch keeps the destination', async () => {
    const res = await api('admin-a', 'put', `/${idA2}`, { description: 'ZZ renamed' });
    expect(num(res.body)).toMatchObject({ description: 'ZZ renamed', type: 'ENS', ens_configuration_id: ensA });
    const off = await api('admin-a', 'patch', `/${idA2}`, { is_active: false });
    expect(num(off.body)).toMatchObject({ is_active: false, ens_configuration_id: ensA });
    expect((await api('admin-a', 'patch', `/${idA2}`, { is_active: true })).body.is_active).toBe(true);
  });

  it('a type change clears the old link even when the body repeats it (Service Registry sends hidden old values)', async () => {
    const res = await api('admin-a', 'put', `/${idA1}`, { type: 'ENS', ens_configuration_id: ensA, ivr_flow_id: flowA, ers_configuration_id: null });
    expect(num(res.body)).toMatchObject({ type: 'ENS', ens_configuration_id: ensA, ivr_flow_id: null });
    await api('admin-a', 'put', `/${idA1}`, { type: 'IVR', ivr_flow_id: flowA });
  });

  it('no type change: an ERS number answered by an IVR keeps both links when only the label changes', async () => {
    await query(`UPDATE emergency_numbers SET type = 'ERS', ers_configuration_id = $2 WHERE id = $1`, [idA1, ersA]);
    const res = await api('admin-a', 'put', `/${idA1}`, { description: 'ZZ label only', ivr_flow_id: flowA });
    expect(num(res.body)).toMatchObject({ type: 'ERS', ivr_flow_id: flowA, ers_configuration_id: ersA });
    await query(`UPDATE emergency_numbers SET type = 'IVR', ers_configuration_id = NULL WHERE id = $1`, [idA1]);
  });

  it('QA: an ERS number answered by an IVR, moved to ERS (same stored type): explicit empty links clear the IVR', async () => {
    await query(`UPDATE emergency_numbers SET type = 'ERS', ers_configuration_id = $2 WHERE id = $1`, [idA1, ersA]);
    const res = await api('admin-a', 'put', `/${idA1}`, { type: 'ERS', ers_configuration_id: ersA, ivr_flow_id: null, ens_configuration_id: null });
    expect(num(res.body)).toMatchObject({ type: 'ERS', ers_configuration_id: ersA, ivr_flow_id: null });
    await query(`UPDATE emergency_numbers SET type = 'IVR', ivr_flow_id = $2, ers_configuration_id = NULL WHERE id = $1`, [idA1, flowA]);
  });

  it('a duplicate number on edit is refused (409) and the row is unchanged', async () => {
    const res = await api('admin-a', 'put', `/${idA2}`, { number: N.a1, type: 'IVR', ivr_flow_id: flowA });
    expect(res.status).toBe(409);
    expect((await rowOf(idA2)).number).toBe(N.a2);
  });

  it('ENS → REJOIN keeps only the ERS link the new type uses', async () => {
    const res = await api('admin-a', 'put', `/${idA2}`, { type: 'REJOIN', ers_configuration_id: ersA });
    expect(num(res.body)).toMatchObject({ type: 'REJOIN', ers_configuration_id: ersA, ens_configuration_id: null, ivr_flow_id: null });
  });
});

describe('edit: tenant isolation', () => {
  it('a tenant admin cannot edit, switch off or remove another tenant\'s number (404, row unchanged)', async () => {
    const before = await rowOf(idB1);
    expect((await api('admin-a', 'put', `/${idB1}`, { description: 'hijack' })).status).toBe(404);
    expect((await api('admin-a', 'patch', `/${idB1}`, { is_active: false })).status).toBe(404);
    expect((await api('admin-a', 'delete', `/${idB1}`)).status).toBe(404);
    const after = await rowOf(idB1);
    expect(after).toMatchObject({ description: before.description, is_active: true, deleted_at: null });
  });

  it('a tenant admin cannot link an own number to another tenant\'s ERS, IVR, ENS or organization', async () => {
    const before = await rowOf(idA2);
    expect((await api('admin-a', 'put', `/${idA2}`, { type: 'ERS', ers_configuration_id: ersB })).status).toBe(403);
    expect((await api('admin-a', 'put', `/${idA2}`, { type: 'IVR', ivr_flow_id: flowB })).status).toBe(403);
    expect((await api('admin-b', 'put', `/${idB1}`, { type: 'ENS', ens_configuration_id: ensA })).status).toBe(403);
    expect((await api('admin-a', 'put', `/${idA2}`, { organization_id: orgB })).status).toBe(403);
    expect(await rowOf(idA2)).toMatchObject({ type: before.type, ers_configuration_id: before.ers_configuration_id, ivr_flow_id: before.ivr_flow_id });
  });

  it('the other direction: tenant B\'s admin cannot see-edit or remove tenant A\'s number', async () => {
    expect((await api('admin-b', 'put', `/${idA1}`, { description: 'hijack' })).status).toBe(404);
    expect((await api('admin-b', 'delete', `/${idA1}`)).status).toBe(404);
    expect((await rowOf(idA1)).deleted_at).toBeNull();
  });

  it('Super Admin in All Tenants mode cannot link tenant A\'s number to tenant B\'s IVR (checked against the number\'s tenant)', async () => {
    const res = await api('sa', 'put', `/${idA1}`, { ivr_flow_id: flowB });
    expect(res.status).toBe(403);
    expect((await rowOf(idA1)).ivr_flow_id).toBe(flowA);
    expect((await api('sa', 'put', `/${idB1}`, { description: 'ZZ SA edit' })).status).toBe(200);
  });
});

describe('remove', () => {
  it('soft delete: the row stays with deleted_at; a second delete is 404', async () => {
    const { rows: [{ id }] } = await query(`SELECT id FROM emergency_numbers WHERE number = $1 AND deleted_at IS NULL`, [N.new1]);
    expect((await api('admin-a', 'delete', `/${id}`)).status).toBe(204);
    expect((await rowOf(id)).deleted_at).not.toBeNull();
    expect((await api('admin-a', 'delete', `/${id}`)).status).toBe(404);
  });

  it('architect: Remove then Add the same number works (the removed record comes back); another tenant cannot take it', async () => {
    const { rows: [{ id }] } = await query(`SELECT id FROM emergency_numbers WHERE number = $1`, [N.new1]);
    expect((await api('admin-b', 'post', '', { number: N.new1, type: 'ERS', ers_configuration_id: ersB })).status).toBe(409);
    const res = await api('admin-a', 'post', '', { number: N.new1, type: 'ENS', ens_configuration_id: ensA, description: 'ZZ back' });
    expect(res.status).toBe(201);
    expect(num(res.body)).toMatchObject({ id: Number(id), tenant_id: tenantA, type: 'ENS', ens_configuration_id: ensA, ivr_flow_id: null, deleted_at: null, description: 'ZZ back' });
  });

  it('architect: clearing the label really clears it', async () => {
    const res = await api('admin-a', 'put', `/${idA2}`, { description: '' });
    expect(num(res.body).description).toBeNull();
  });
});

describe('history of number changes (increment 1b)', () => {
  const history = async (id) => (await query(
    `SELECT action, details, tenant_id FROM audit_logs WHERE entity_type = 'emergency_number' AND entity_id = $1 ORDER BY id`,
    [String(id)])).rows;
  let id;

  it('add, label change, no-op edit, switch off / on, destination change: one entry each (none for a no-op)', async () => {
    const add = await api('admin-a', 'post', '', { number: N.hist, type: 'IVR', ivr_flow_id: flowA, description: 'ZZ one' });
    expect(add.status).toBe(201);
    id = add.body.id;
    await api('admin-a', 'put', `/${id}`, { description: 'ZZ two' });
    await api('admin-a', 'put', `/${id}`, { description: 'ZZ two' });                 // nothing changes
    await api('admin-a', 'put', `/${id}`, { is_active: false });
    await api('admin-a', 'put', `/${id}`, { is_active: true });
    await api('admin-a', 'put', `/${id}`, { type: 'ENS', ens_configuration_id: ensA, ivr_flow_id: null });
    const h = await history(id);
    expect(h.map((r) => r.action)).toEqual(['number.added', 'number.changed', 'number.switched_off', 'number.switched_on', 'number.changed']);
    expect(h.every((r) => Number(r.tenant_id) === Number(tenantA) && r.details.number === N.hist)).toBe(true);
    expect(h[1].details.changes).toEqual({ description: ['ZZ one', 'ZZ two'] });
    expect(h[4].details.changes.type).toEqual(['IVR', 'ENS']);
    expect(h[4].details.changes.ivr_flow_id).toEqual([{ id: String(flowA), name: 'ZZ IVR A' }, null]);
    expect(h[4].details.changes.ens_configuration_id).toEqual([null, { id: String(ensA), name: 'ZZ ENS A' }]);
    expect(h[4].details.type).toBe('ENS');
  });

  it('QA: same kind, another destination (ENS A → ENS A2): the entry carries the type and both names', async () => {
    const { rows: [{ id: ensA2 }] } = await query(
      `INSERT INTO ens_configurations (tenant_id, organization_id, name) VALUES ($1,$2,'ZZ ENS A2') RETURNING id`, [tenantA, orgA]);
    expect((await api('admin-a', 'put', `/${id}`, { ens_configuration_id: Number(ensA2) })).status).toBe(200);
    const last = (await history(id)).at(-1);
    expect(last.action).toBe('number.changed');
    expect(last.details.type).toBe('ENS');
    expect(last.details.changes).toEqual({ ens_configuration_id: [{ id: String(ensA), name: 'ZZ ENS A' }, { id: String(ensA2), name: 'ZZ ENS A2' }] });
    await api('admin-a', 'put', `/${id}`, { ens_configuration_id: ensA });
    await query(`DELETE FROM ens_configurations WHERE id = $1`, [ensA2]);
  });

  it('a link to another tenant\'s configuration (old data) shows its id, never the other tenant\'s name', async () => {
    await query(`UPDATE emergency_numbers SET ers_configuration_id = $2 WHERE id = $1`, [id, ersB]);   // legacy cross-tenant link
    expect((await api('admin-a', 'put', `/${id}`, { ers_configuration_id: null })).status).toBe(200);
    const last = (await history(id)).at(-1);
    expect(last.details.changes.ers_configuration_id).toEqual([{ id: String(ersB), name: null }, null]);
    expect(JSON.stringify(last.details)).not.toMatch(/ZZ ERS B/);
  });

  it('a refused change writes no entry', async () => {
    const before = (await history(id)).length;
    expect((await api('admin-a', 'put', `/${id}`, { number: N.a1 })).status).toBe(409);      // duplicate number
    expect((await api('admin-a', 'put', `/${id}`, { ivr_flow_id: flowB })).status).toBe(403); // another tenant's IVR
    expect((await api('admin-b', 'put', `/${id}`, { description: 'x' })).status).toBe(404);
    expect((await api('admin-b', 'delete', `/${id}`)).status).toBe(404);
    expect((await history(id)).length).toBe(before);
    // a refused add (duplicate number) writes no entry for the number it collided with
    const a1Before = (await history(idA1)).length;
    expect((await api('admin-a', 'post', '', { number: N.a1, type: 'IVR', ivr_flow_id: flowA })).status).toBe(409);
    expect((await history(idA1)).length).toBe(a1Before);
  });

  it('remove, then add again: removed keeps the settings, revived records the previous ones', async () => {
    expect((await api('admin-a', 'delete', `/${id}`)).status).toBe(204);
    expect((await api('admin-a', 'post', '', { number: N.hist, type: 'ERS', ers_configuration_id: ersA })).status).toBe(201);
    const h = await history(id);
    const removed = h.at(-2); const revived = h.at(-1);
    expect(removed.action).toBe('number.removed');
    expect(removed.details.previous).toMatchObject({ type: 'ENS', description: 'ZZ two', is_active: true });
    expect(revived.action).toBe('number.revived');
    expect(revived.details.previous).toMatchObject({ type: 'ENS', description: 'ZZ two' });
    expect(revived.details.changes.type).toEqual(['ENS', 'ERS']);
  });

  it('the Audit API shows a number\'s history to its own tenant (and Super Admin) only', async () => {
    const get = async (who) => request(server).get(`/api/v1/audit?entity_type=emergency_number&entity_id=${id}&limit=50`)
      .set('Authorization', `Bearer ${await token(who)}`);
    const a = await get('admin-a');
    expect(a.status).toBe(200);
    expect(a.body.entries.length).toBeGreaterThanOrEqual(7);
    expect(a.body.entries.every((e) => e.entity_id === String(id))).toBe(true);
    expect((await get('admin-b')).body.entries).toEqual([]);
    expect((await get('sa')).body.entries.length).toBe(a.body.entries.length);
    // the other direction: tenant B's number history is not shown to tenant A's admin
    expect((await api('admin-b', 'put', `/${idB1}`, { description: 'ZZ B label' })).status).toBe(200);
    const b = await request(server).get(`/api/v1/audit?entity_type=emergency_number&entity_id=${idB1}`).set('Authorization', `Bearer ${await token('admin-b')}`);
    expect(b.body.entries.length).toBeGreaterThanOrEqual(1);
    expect(b.body.entries.every((e) => e.entity_id === String(idB1))).toBe(true);
    const aOnB = await request(server).get(`/api/v1/audit?entity_type=emergency_number&entity_id=${idB1}`).set('Authorization', `Bearer ${await token('admin-a')}`);
    expect(aOnB.body.entries).toEqual([]);
  });
});

describe('IVR builder changes write number history (increment 1c)', () => {
  const history = async (id) => (await query(
    `SELECT action, details, tenant_id FROM audit_logs WHERE entity_type = 'emergency_number' AND entity_id = $1 ORDER BY id`,
    [String(id)])).rows;
  const ivr = async (who, method, path, body) => {
    const r = request(server)[method](`/api/v1/ivr/flows${path}`).set('Authorization', `Bearer ${await token(who)}`);
    return body ? r.send(body) : r;
  };

  beforeAll(async () => {
    ({ rows: [{ id: flowC, flow_uuid: flowCUuid }] } = await query(
      `INSERT INTO ivr_flows (tenant_id, organization_id, name, graph) VALUES ($1,$2,'ZZ IVR C','{}') RETURNING id, flow_uuid`, [tenantA, orgA]));
    flowC = Number(flowC);
    ({ rows: [{ id: idIvr }] } = await query(
      `INSERT INTO emergency_numbers (tenant_id, number, type, is_active) VALUES ($1,$2,'IVR',true) RETURNING id`, [tenantA, N.ivr]));
    idIvr = Number(idIvr);
  });

  it('bind and unbind write one entry each, with the IVR name and the number\'s tenant; a repeat bind writes none', async () => {
    expect((await ivr('admin-a', 'patch', `/${flowCUuid}/bind`, { emergency_number_id: idIvr })).status).toBe(200);
    let h = await history(idIvr);
    expect(h).toHaveLength(1);
    expect(h[0].action).toBe('number.changed');
    expect(Number(h[0].tenant_id)).toBe(Number(tenantA));
    expect(h[0].details).toMatchObject({ number: N.ivr, type: 'IVR', changes: { ivr_flow_id: [null, { id: String(flowC), name: 'ZZ IVR C' }] } });

    expect((await ivr('admin-a', 'patch', `/${flowCUuid}/bind`, { emergency_number_id: idIvr })).status).toBe(200);
    expect(await history(idIvr)).toHaveLength(1);

    expect((await ivr('admin-a', 'patch', `/${flowCUuid}/unbind`, { emergency_number_id: idIvr })).status).toBe(200);
    h = await history(idIvr);
    expect(h).toHaveLength(2);
    expect(h[1].details.changes).toEqual({ ivr_flow_id: [{ id: String(flowC), name: 'ZZ IVR C' }, null] });
  });

  it('refused bind / unbind write nothing (other tenant\'s flow or number, number not bound)', async () => {
    const before = (await history(idIvr)).length;
    const bBefore = (await history(idB1)).length;
    expect((await ivr('admin-b', 'patch', `/${flowCUuid}/bind`, { emergency_number_id: idIvr })).status).toBe(404);
    expect((await ivr('admin-a', 'patch', `/${flowCUuid}/bind`, { emergency_number_id: Number(idB1) })).status).toBe(404);
    expect((await ivr('admin-a', 'patch', `/${flowCUuid}/unbind`, { emergency_number_id: idIvr })).status).toBe(404);
    expect((await ivr('op-a', 'patch', `/${flowCUuid}/bind`, { emergency_number_id: idIvr })).status).toBe(403);
    expect((await ivr('op-a', 'patch', `/${flowCUuid}/unbind`, { emergency_number_id: idIvr })).status).toBe(403);
    expect((await history(idIvr)).length).toBe(before);
    expect((await history(idB1)).length).toBe(bBefore);
    expect((await rowOf(idIvr)).ivr_flow_id).toBeNull();
  });

  it('deleting the IVR flow unbinds its numbers: one entry per live number, none for a removed one', async () => {
    const { rows: [{ id: id2 }] } = await query(
      `INSERT INTO emergency_numbers (tenant_id, number, type, ivr_flow_id, is_active) VALUES ($1,$2,'IVR',$3,true) RETURNING id`, [tenantA, N.ivr2, flowC]);
    const { rows: [{ id: idGone }] } = await query(
      `INSERT INTO emergency_numbers (tenant_id, number, type, ivr_flow_id, is_active, deleted_at) VALUES ($1,$2,'IVR',$3,true, now()) RETURNING id`, [tenantA, N.gone, flowC]);
    expect((await ivr('admin-a', 'patch', `/${flowCUuid}/bind`, { emergency_number_id: idIvr })).status).toBe(200);
    const before = (await history(idIvr)).length;
    expect((await ivr('admin-a', 'delete', `/${flowCUuid}`)).status).toBe(200);
    const deleted = { reason: 'ivr_flow_deleted', changes: { ivr_flow_id: [{ id: String(flowC), name: 'ZZ IVR C' }, null] } };
    const h = await history(idIvr);
    expect(h).toHaveLength(before + 1);
    expect(h.at(-1).details).toMatchObject(deleted);
    const h2 = await history(id2);
    expect(h2).toHaveLength(1);
    expect(h2[0].details).toMatchObject({ number: N.ivr2, ...deleted });
    expect(await history(idGone)).toHaveLength(0);
    expect((await rowOf(idIvr)).ivr_flow_id).toBeNull();
    expect((await rowOf(id2)).ivr_flow_id).toBeNull();
    // binding to the deleted flow is refused and writes nothing
    expect((await ivr('admin-a', 'patch', `/${flowCUuid}/bind`, { emergency_number_id: idIvr })).status).toBe(404);
    expect(await history(idIvr)).toHaveLength(before + 1);
  });
});
