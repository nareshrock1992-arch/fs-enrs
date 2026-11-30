/**
 * IVR draft conflict check (KF-26 follow-up) — PUT /ivr/flows/:uuid with
 * expected_draft_hash. A builder tab must not silently overwrite a draft that
 * changed elsewhere; clients that do not send the hash keep the old behaviour.
 * Real Postgres (same harness as ivr.test.js).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import server from '../../../server.js';
import { query } from '../../db/pool.js';

let token = '';
let tenantId = null;
let flowUuid = '';
let flowId = null;

const graphA = {
  entry_node_id: 'n1',
  nodes: { n1: { type: 'say', text: 'Hello', next: 'n2' }, n2: { type: 'hangup' } },
  _layout: { n1: { x: 100, y: 100 }, n2: { x: 400, y: 100 } },
};
const withText = (text) => ({ ...graphA, nodes: { ...graphA.nodes, n1: { ...graphA.nodes.n1, text } } });

const put = (body) => request(server).put(`/api/v1/ivr/flows/${flowUuid}`).set('Authorization', `Bearer ${token}`).send(body);
const get = () => request(server).get(`/api/v1/ivr/flows/${flowUuid}`).set('Authorization', `Bearer ${token}`);
const storedText = async () => (await query(`SELECT graph FROM ivr_flows WHERE id = $1`, [flowId])).rows[0].graph.nodes.n1.text;

beforeAll(async () => {
  const t = await query(`INSERT INTO tenants (name, code) VALUES ('IVR Draft Conflict Tenant', $1) RETURNING id`,
    [`ivr-dc-${Date.now()}`]);
  tenantId = t.rows[0].id;
  const hash = await bcrypt.hash('Admin1234!', 12);
  await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
     VALUES ('ivr-dc-admin@test.local', $1, 'ADMIN', $2, true, 'IVR DC Admin')`, [hash, tenantId]);
  const login = await request(server).post('/api/v1/auth/login').send({ email: 'ivr-dc-admin@test.local', password: 'Admin1234!' });
  token = login.body.token;

  const created = await request(server).post('/api/v1/ivr/flows').set('Authorization', `Bearer ${token}`)
    .send({ name: `Draft conflict ${Date.now()}` });
  flowUuid = created.body.flow.flow_uuid;
  flowId = created.body.flow.id;
  const first = await put({ graph: graphA });
  expect(first.status).toBe(200);
});

afterAll(async () => {
  if (flowId) await query(`DELETE FROM ivr_flow_versions WHERE ivr_flow_id = $1`, [flowId]);
  if (flowId) await query(`DELETE FROM ivr_flows WHERE id = $1`, [flowId]);
  if (tenantId) await query(`DELETE FROM users WHERE tenant_id = $1`, [tenantId]);
  if (tenantId) await query(`DELETE FROM tenants WHERE id = $1`, [tenantId]);
});

describe('IVR draft conflict check', () => {
  it('GET flow returns a draft fingerprint', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.flow.draft_hash).toMatch(/^[0-9a-f]{32}$/);
  });

  it('save with the current fingerprint succeeds and returns the new one', async () => {
    const before = (await get()).body.flow.draft_hash;
    const res = await put({ graph: withText('v2'), expected_draft_hash: before });
    expect(res.status).toBe(200);
    expect(res.body.flow.draft_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(res.body.flow.draft_hash).not.toBe(before);
    expect(res.body.flow.draft_hash).toBe((await get()).body.flow.draft_hash);
    expect(await storedText()).toBe('v2');
  });

  it('save with an old fingerprint is refused (409) and the stored draft is unchanged', async () => {
    const tabB = (await get()).body.flow.draft_hash;             // tab B opens the builder
    const a = await put({ graph: withText('saved by tab A'), expected_draft_hash: tabB });   // tab A saves
    expect(a.status).toBe(200);
    const b = await put({ graph: withText('stale tab B'), expected_draft_hash: tabB });       // tab B saves on old copy
    expect(b.status).toBe(409);
    expect(b.body.error).toBe('DRAFT_CONFLICT');
    expect(b.body.message).toMatch(/changed in another window/);
    expect(b.body.updated_by_email).toBe('ivr-dc-admin@test.local');
    expect(await storedText()).toBe('saved by tab A');
    // tab B reloads → gets the new fingerprint → can save again
    const reloaded = (await get()).body.flow.draft_hash;
    const b2 = await put({ graph: withText('tab B after reload'), expected_draft_hash: reloaded });
    expect(b2.status).toBe(200);
    expect(await storedText()).toBe('tab B after reload');
  });

  it('save without a fingerprint keeps the old behaviour (backward compatible)', async () => {
    const res = await put({ graph: withText('no hash client') });
    expect(res.status).toBe(200);
    expect(await storedText()).toBe('no hash client');
  });

  it('a deploy record (updated_at bump, same draft) does not cause a false conflict', async () => {
    const h = (await get()).body.flow.draft_hash;
    await query(`UPDATE ivr_flows SET last_deployed_at = now(), updated_at = now() WHERE id = $1`, [flowId]);
    const res = await put({ graph: withText('after deploy'), expected_draft_hash: h });
    expect(res.status).toBe(200);
  });

  it('a rename does not change the draft fingerprint', async () => {
    const h = (await get()).body.flow.draft_hash;
    const r = await put({ name: `Renamed ${Date.now()}` });
    expect(r.status).toBe(200);
    expect(r.body.flow.draft_hash).toBe(h);
    const res = await put({ graph: withText('after rename'), expected_draft_hash: h });
    expect(res.status).toBe(200);
  });

  it('two saves racing on the same fingerprint: exactly one wins, the other gets 409', async () => {
    const h = (await get()).body.flow.draft_hash;
    const [r1, r2] = await Promise.all([
      put({ graph: withText('race 1'), expected_draft_hash: h }),
      put({ graph: withText('race 2'), expected_draft_hash: h }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const winner = r1.status === 200 ? 'race 1' : 'race 2';
    expect(await storedText()).toBe(winner);
  });

  // KF-29: the save committed but its reply was lost; the client retries the SAME
  // graph with the fingerprint it had before. Nothing would be overwritten → 200.
  it('a replay of the identical graph with the previous fingerprint succeeds (200), not a conflict', async () => {
    const h0 = (await get()).body.flow.draft_hash;
    const first = await put({ graph: withText('replayed save'), expected_draft_hash: h0 });
    expect(first.status).toBe(200);
    const h1 = first.body.flow.draft_hash;
    expect(h1).not.toBe(h0);
    const replay = await put({ graph: withText('replayed save'), expected_draft_hash: h0 });   // reply of `first` "lost"
    expect(replay.status).toBe(200);
    expect(replay.body.flow.draft_hash).toBe(h1);
    expect(await storedText()).toBe('replayed save');
  });

  it('the replay check uses the stored (canonical jsonb) form: different key order still counts as the same graph', async () => {
    const h0 = (await get()).body.flow.draft_hash;
    const g = withText('key order');
    expect((await put({ graph: g, expected_draft_hash: h0 })).status).toBe(200);
    const reordered = { _layout: g._layout, nodes: { n2: g.nodes.n2, n1: { next: 'n2', text: 'key order', type: 'say' } }, entry_node_id: 'n1' };
    const replay = await put({ graph: reordered, expected_draft_hash: h0 });
    expect(replay.status).toBe(200);
  });

  it('a different graph with the previous fingerprint is still a conflict (409), nothing saved', async () => {
    const h0 = (await get()).body.flow.draft_hash;
    expect((await put({ graph: withText('committed'), expected_draft_hash: h0 })).status).toBe(200);
    const stale = await put({ graph: withText('something else'), expected_draft_hash: h0 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('DRAFT_CONFLICT');
    expect(await storedText()).toBe('committed');
  });

  it('a malformed fingerprint is rejected by validation (400), nothing saved', async () => {
    const before = await storedText();
    const res = await put({ graph: withText('bad hash'), expected_draft_hash: 'not-a-hash' });
    expect(res.status).toBe(400);
    expect(await storedText()).toBe(before);
  });
});
