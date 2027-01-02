/**
 * PBX W0 PR-H (MTT-05 start) — two-tenant isolation suite for Number Management, against the REAL database and the
 * REAL app (server.js). FreeSWITCH is a fake that answers nothing (the routing check is not under test here).
 * Brief: FS-ENGINEERING/feature-briefs/pbx-w0-security-fixes.md → PR-H; tenant model: middleware/tenantScope.js;
 * SUPER_ADMIN rule: GOVERNANCE.md → "SUPER_ADMIN Global Administrative Access".
 *
 * Two tenants built as mirror images (same IVR / ENS / ERS / organization names, same labels), so checks compare ids
 * and tenant ids, never names alone. Every check runs in BOTH directions (A against B, B against A), over every API
 * that reads or writes numbers:
 *   /services (list, get, create, edit, remove, re-add of a removed number), /settings/emergency-numbers (Bind window),
 *   /pbx/numbers + /pbx/numbers/explain (Numbers page, Test a number), /audit (number history),
 *   /ivr/flows (list count, detail bound_numbers, bind, unbind, delete), /deployment/flows, /ens/configurations.
 * Each refusal has a positive control (the same call on the caller's own data succeeds), and forged tenant_id values
 * (query and body) are tried on every cross-tenant attempt.
 * Plus: roles (operator, supervisor, viewer, a tenant user without a tenant), no token, and SUPER_ADMIN's approved
 * scope (All Tenants sees and manages all; ?tenant_id narrows reads AND writes; a malformed tenant_id is refused;
 * writes need a target tenant; no cross-tenant links even in All Tenants mode).
 *
 * Recorded findings (F-1…F-6): FS-ENGINEERING/reviews/fs-enrs/test__enrs-pbx-tenant-isolation.md. F-3 (a number linked to
 * another tenant's service in old data) is fixed: the F-3 block below is now normal security tests; call time and the
 * generated dialplan are covered in f3TenantLink.test.js.
 *
 * Not possible today (it.todo, grows with REL-2): the same service number in two tenants (emergency_numbers.number is
 * unique across tenants until D-7 pt 8), extension 1001 in two tenants (extensions are REL-9), resolver contexts
 * (MTT-02), the internal Lua number lookup (number only, internal key; tenant comes from the number).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';

vi.mock('../../services/eslService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  eslCommand: vi.fn(async () => ''),
}));

const { default: server } = await import('../../../server.js');
const { query } = await import('../../db/pool.js');
const { loginLimiter } = await import('../../routes/v1/auth.js');
const { explainLimiter } = await import('../../routes/v1/pbx.js');

const TS = Date.now();
const SUFFIX = String(TS).slice(-6);
const PW = 'Iso!Numbers1';
const mail = (n) => `iso-${n.toLowerCase()}-${TS}@test.local`;   // sign-in lowercases the email
const users = {};              // name → id
let seq = 0;
const freshNumber = () => `78${SUFFIX}${String(++seq).padStart(2, '0')}`;   // never used by another tenant

// Mirror tenants: same names everywhere.
const T = { A: { key: 'A' }, B: { key: 'B' } };
T.A.num = { ivr: `76${SUFFIX}1`, ens: `76${SUFFIX}2`, ers: `76${SUFFIX}3`, gone: `76${SUFFIX}4` };
T.B.num = { ivr: `77${SUFFIX}1`, ens: `77${SUFFIX}2`, ers: `77${SUFFIX}3`, gone: `77${SUFFIX}4` };
const live = (t) => [t.ids.ivr, t.ids.ens, t.ids.ers];

async function makeUser(name, role, tenantId) {
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name) VALUES ($1,$2,$3,$4,true,$5) RETURNING id`,
    [mail(name), await bcrypt.hash(PW, 4), role, tenantId, `Iso ${name}`]);
  users[name] = Number(u.id);
}
const tokens = {};
async function token(name) {
  if (tokens[name]) return tokens[name];
  const res = await request(server).post('/api/v1/auth/login').send({ email: mail(name), password: PW });
  if (!res.body.token) throw new Error(`login failed for ${name}: ${res.status}`);
  return (tokens[name] = res.body.token);
}
const call = async (who, method, path, body) => {
  const r = request(server)[method](`/api/v1${path}`).set('Authorization', `Bearer ${await token(who)}`);
  return body ? r.send(body) : r;
};
const rowOf = async (id) => (await query(`SELECT * FROM emergency_numbers WHERE id = $1`, [id])).rows[0];
const ids = (list) => list.map((x) => Number(x.id));
const historyCount = async (id) => Number((await query(
  `SELECT COUNT(*)::int AS n FROM audit_logs WHERE entity_type = 'emergency_number' AND entity_id = $1`, [String(id)])).rows[0].n);
const flowDeleted = async (id) => (await query(`SELECT deleted_at FROM ivr_flows WHERE id = $1`, [id])).rows[0].deleted_at !== null;
// the same row, field for field (the routing links, the label, the switch, the removal and the tenant)
const FIELDS = ['tenant_id', 'number', 'type', 'description', 'is_active', 'deleted_at', 'ivr_flow_id', 'ens_configuration_id',
  'ers_configuration_id', 'organization_id'];
const snap = (r) => JSON.stringify(FIELDS.map((f) => String(r[f])));
const newFlow = async (t, name) => {
  const { rows: [f] } = await query(
    `INSERT INTO ivr_flows (tenant_id, organization_id, name, graph) VALUES ($1,$2,$3,'{}') RETURNING id, flow_uuid`, [t.id, t.org, name]);
  return { id: Number(f.id), uuid: f.flow_uuid };
};
const addNumber = async (t, number, type, col, val, extra = {}) => Number((await query(
  `INSERT INTO emergency_numbers (tenant_id, number, type, ${col}, description, is_active, deleted_at)
   VALUES ($1,$2,$3,$4,'ZZ Same label',true,$5) RETURNING id`,
  [t.id, number, type, val, extra.deleted ? new Date() : null])).rows[0].id);

beforeAll(async () => {
  for (const t of [T.A, T.B]) {
    t.id = Number((await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`,
      [`ZZ Iso ${t.key} ${TS}`, `iso${t.key.toLowerCase()}-${TS}`])).rows[0].id);
    t.org = Number((await query(`INSERT INTO organizations (tenant_id, name) VALUES ($1,'ZZ Iso Org') RETURNING id`, [t.id])).rows[0].id);
    ({ id: t.flow, uuid: t.flowUuid } = await newFlow(t, 'ZZ Main menu'));
    ({ id: t.flow2, uuid: t.flow2Uuid } = await newFlow(t, 'ZZ Spare menu'));
    t.ens = Number((await query(`INSERT INTO ens_configurations (tenant_id, organization_id, name) VALUES ($1,$2,'ZZ Fire alert') RETURNING id`, [t.id, t.org])).rows[0].id);
    t.ers = Number((await query(`INSERT INTO ers_configurations (tenant_id, organization_id, name) VALUES ($1,$2,'ZZ Response') RETURNING id`, [t.id, t.org])).rows[0].id);
    t.ids = {
      ivr: await addNumber(t, t.num.ivr, 'IVR', 'ivr_flow_id', t.flow),
      ens: await addNumber(t, t.num.ens, 'ENS', 'ens_configuration_id', t.ens),
      ers: await addNumber(t, t.num.ers, 'ERS', 'ers_configuration_id', t.ers),
      gone: await addNumber(t, t.num.gone, 'ERS', 'ers_configuration_id', t.ers, { deleted: true }),   // a removed number
    };
    t.admin = `admin-${t.key}`; t.op = `op-${t.key}`; t.sup = `sup-${t.key}`; t.viewer = `viewer-${t.key}`;
    await makeUser(t.admin, 'ADMIN', t.id);
    await makeUser(t.op, 'OPERATOR', t.id);
    await makeUser(t.sup, 'SUPERVISOR', t.id);
    await makeUser(t.viewer, 'VIEWER', t.id);
  }
  await makeUser('sa', 'SUPER_ADMIN', null);
});

afterAll(async () => {
  const tenants = [T.A.id, T.B.id];
  const uids = Object.values(users);
  // cleanup by tenant and by this run's users, never by number (numbers become per-tenant with REL-2)
  await query(`DELETE FROM audit_logs WHERE tenant_id = ANY($1::int[]) OR user_id = ANY($2::int[])
    OR (entity_type = 'emergency_number' AND entity_id IN (SELECT id::text FROM emergency_numbers WHERE tenant_id = ANY($1::int[])))`,
  [tenants, uids]);
  await query(`DELETE FROM emergency_numbers WHERE tenant_id = ANY($1::int[])`, [tenants]);
  await query(`DELETE FROM user_sessions WHERE user_id = ANY($1::int[])`, [uids]).catch(() => {});
  await query(`DELETE FROM users WHERE id = ANY($1::int[])`, [uids]);
  await query(`DELETE FROM ivr_flows WHERE tenant_id = ANY($1::int[])`, [tenants]);
  await query(`DELETE FROM ens_configurations WHERE tenant_id = ANY($1::int[])`, [tenants]);
  await query(`DELETE FROM ers_configurations WHERE tenant_id = ANY($1::int[])`, [tenants]);
  await query(`DELETE FROM organizations WHERE tenant_id = ANY($1::int[])`, [tenants]);
  await query(`DELETE FROM tenants WHERE id = ANY($1::int[])`, [tenants]);
});

beforeEach(async () => {
  for (const key of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) await loginLimiter.resetKey(key);
  for (const id of Object.values(users)) await explainLimiter.resetKey(`user:${id}`);   // keyed per user
});

// ── Both directions ────────────────────────────────────────────────────────────────────────────────────────────────
for (const [me, them] of [[T.A, T.B], [T.B, T.A]]) {
  const forged = () => [`?tenant_id=${them.id}`, ''];   // with and without a forged tenant in the query

  describe(`tenant ${me.key} against tenant ${them.key}`, () => {
    it('lists: own numbers only, also with a forged tenant_id (services, Bind window, Numbers page)', async () => {
      for (const q of forged()) {
        const s = await call(me.admin, 'get', `/services?limit=1000${q ? `&${q.slice(1)}` : ''}`);
        expect(s.status).toBe(200);
        expect(ids(s.body.services)).toEqual(expect.arrayContaining(live(me)));
        expect(ids(s.body.services).some((id) => Object.values(them.ids).includes(id))).toBe(false);

        const b = await call(me.admin, 'get', `/settings/emergency-numbers${q}`);
        expect(b.status).toBe(200);
        expect(ids(b.body.numbers)).toEqual(expect.arrayContaining(live(me)));
        expect(b.body.numbers.every((n) => Number(n.tenant_id) === me.id)).toBe(true);

        const p = await call(me.admin, 'get', `/pbx/numbers${q}`);
        expect(p.status).toBe(200);
        const rows = p.body.numbers ?? p.body.items;
        expect(ids(rows)).toEqual(expect.arrayContaining(live(me)));
        expect(ids(rows).some((id) => Object.values(them.ids).includes(id))).toBe(false);
      }
    });

    it('operator reads own numbers only and cannot write, even its own', async () => {
      const list = await call(me.op, 'get', `/services?limit=1000&tenant_id=${them.id}`);
      expect(list.status).toBe(200);
      expect(ids(list.body.services)).toEqual(expect.arrayContaining(live(me)));
      expect(ids(list.body.services).some((id) => Object.values(them.ids).includes(id))).toBe(false);
      expect((await call(me.op, 'get', `/services/${me.ids.ivr}`)).status).toBe(200);
      expect((await call(me.op, 'get', `/services/${them.ids.ivr}`)).status).toBe(404);
      expect((await call(me.op, 'put', `/services/${me.ids.ivr}`, { description: 'ZZ op edit' })).status).toBe(403);
      expect((await call(me.op, 'delete', `/services/${me.ids.ivr}`)).status).toBe(403);
      expect((await call(me.op, 'post', '/services', { number: freshNumber(), type: 'IVR', ivr_flow_id: me.flow })).status).toBe(403);
    });

    it('reads one number: own 200, the other tenant\'s 404 with nothing of theirs, also with a forged tenant_id', async () => {
      expect((await call(me.admin, 'get', `/services/${me.ids.ens}`)).status).toBe(200);
      for (const q of forged()) {
        for (const id of [...live(them), them.ids.gone]) {
          const r = await call(me.admin, 'get', `/services/${id}${q}`);
          expect(r.status).toBe(404);
          const text = JSON.stringify(r.body);
          expect(text).not.toContain(String(them.id));
          expect(text).not.toMatch(/ZZ (Main menu|Fire alert|Response)/);
        }
      }
    });

    it('cannot edit or remove the other tenant\'s numbers (forged tenant_id in query and body too); rows and history unchanged', async () => {
      for (const id of live(them)) {
        const before = snap(await rowOf(id));
        const hist = await historyCount(id);
        for (const q of forged()) {
          expect((await call(me.admin, 'put', `/services/${id}${q}`, { description: 'ZZ hijack', is_active: false, tenant_id: them.id })).status).toBe(404);
          expect((await call(me.admin, 'patch', `/services/${id}${q}`, { description: 'ZZ hijack', tenant_id: them.id })).status).toBe(404);
          expect((await call(me.admin, 'delete', `/services/${id}${q}`)).status).toBe(404);
        }
        expect(snap(await rowOf(id))).toBe(before);
        expect(await historyCount(id)).toBe(hist);
      }
    });

    it('positive control: edits and removes its own number', async () => {
      const n = freshNumber();
      expect((await call(me.admin, 'post', '/services', { number: n, type: 'IVR', ivr_flow_id: me.flow })).status).toBe(201);
      const id = Number((await query(`SELECT id FROM emergency_numbers WHERE number = $1 AND tenant_id = $2`, [n, me.id])).rows[0].id);
      expect((await call(me.admin, 'put', `/services/${id}`, { description: 'ZZ own edit' })).status).toBe(200);
      expect((await rowOf(id)).description).toBe('ZZ own edit');
      expect((await call(me.admin, 'delete', `/services/${id}`)).status).toBe(204);
      expect((await rowOf(id)).deleted_at).not.toBeNull();
    });

    it('cannot point its own number at the other tenant\'s IVR / ENS / ERS / organization, nor move it to the other tenant', async () => {
      const before = snap(await rowOf(me.ids.ivr));
      for (const body of [{ ivr_flow_id: them.flow }, { type: 'ENS', ens_configuration_id: them.ens, ivr_flow_id: null },
        { type: 'ERS', ers_configuration_id: them.ers, ivr_flow_id: null }]) {
        const r = await call(me.admin, 'put', `/services/${me.ids.ivr}`, body);
        expect(r.status).toBe(403);                      // approved answer for a link to another tenant (numbersManage)
        expect(JSON.stringify(r.body)).not.toMatch(/ZZ (Main menu|Fire alert|Response)/);
      }
      expect([400, 403]).toContain((await call(me.admin, 'put', `/services/${me.ids.ivr}`, { organization_id: them.org })).status);
      // a tenant_id in the body is never trusted for a tenant user: accepted, ignored
      expect((await call(me.admin, 'put', `/services/${me.ids.ivr}`, { tenant_id: them.id, description: 'ZZ Same label' })).status).toBe(200);
      expect(snap(await rowOf(me.ids.ivr))).toBe(before);
    });

    it('creates in its own tenant only, whatever tenant_id it carries; other tenants\' links and organization are refused', async () => {
      const n = freshNumber();
      expect((await call(me.admin, 'post', `/services?tenant_id=${them.id}`, { number: n, type: 'IVR', ivr_flow_id: me.flow, tenant_id: them.id })).status).toBe(201);
      const { rows } = await query(`SELECT tenant_id FROM emergency_numbers WHERE number = $1`, [n]);
      expect(rows.map((r) => Number(r.tenant_id))).toEqual([me.id]);
      const n2 = freshNumber();
      expect((await call(me.admin, 'post', '/services', { number: n2, type: 'IVR', ivr_flow_id: them.flow })).status).toBe(403);
      expect((await call(me.admin, 'post', '/services', { number: n2, type: 'ENS', ens_configuration_id: them.ens })).status).toBe(403);
      expect((await call(me.admin, 'post', '/services', { number: n2, type: 'ERS', ers_configuration_id: them.ers })).status).toBe(403);
      expect([400, 403]).toContain((await call(me.admin, 'post', '/services', { number: n2, type: 'IVR', ivr_flow_id: me.flow, organization_id: them.org })).status);
      expect((await query(`SELECT 1 FROM emergency_numbers WHERE number = $1`, [n2])).rows).toHaveLength(0);
    });

    it('adding or renaming onto the other tenant\'s number fails generically (409) and changes nothing there (F-2)', async () => {
      const before = snap(await rowOf(them.ids.ers));
      const add = await call(me.admin, 'post', '/services', { number: them.num.ers, type: 'ERS', ers_configuration_id: me.ers });
      const rename = await call(me.admin, 'put', `/services/${me.ids.ers}`, { number: them.num.ers });
      for (const r of [add, rename]) {
        expect(r.status).toBe(409);
        const text = JSON.stringify(r.body);
        expect(text).not.toContain(String(them.id));
        expect(text).not.toMatch(/ZZ (Response|Iso)/);
      }
      expect(snap(await rowOf(them.ids.ers))).toBe(before);
      expect((await rowOf(me.ids.ers)).number).toBe(me.num.ers);
    });

    it('re-adding the other tenant\'s REMOVED number does not revive their record (409; theirs stays removed and unchanged)', async () => {
      const before = snap(await rowOf(them.ids.gone));
      const hist = await historyCount(them.ids.gone);
      const r = await call(me.admin, 'post', `/services?tenant_id=${them.id}`, { number: them.num.gone, type: 'ERS', ers_configuration_id: me.ers, tenant_id: them.id });
      expect(r.status).toBe(409);
      expect(snap(await rowOf(them.ids.gone))).toBe(before);
      expect(await historyCount(them.ids.gone)).toBe(hist);
    });

    it('Test a number: the other tenant\'s number is "not set up", with nothing of theirs in the answer', async () => {
      const own = await call(me.admin, 'post', '/pbx/numbers/explain', { number: me.num.ivr });
      expect(own.status).toBe(200);
      expect(own.body.found).toBe(true);
      expect(own.body.destination).not.toBeNull();
      for (const n of Object.values(them.num)) {
        const r = await call(me.admin, 'post', `/pbx/numbers/explain?tenant_id=${them.id}`, { number: n, tenant_id: them.id });
        expect(r.status).toBe(200);
        expect(r.body.found).toBe(false);
        expect(r.body.verdict).toBe('not_found');
        expect(r.body.destination).toBeNull();
        expect(r.body.tenant).toBeUndefined();
        expect(JSON.stringify(r.body)).not.toMatch(/ZZ (Iso|Main menu|Fire alert|Response)/);
      }
    });

    it('number history: own visible; the other tenant\'s (which exists) is empty, also with a forged tenant filter', async () => {
      const theirMark = `ZZ history of ${them.key} (pass ${me.key})`;
      const myMark = `ZZ history of ${me.key} (pass ${me.key})`;
      expect((await call(them.admin, 'put', `/services/${them.ids.ens}`, { description: theirMark })).status).toBe(200);
      expect((await call(me.admin, 'put', `/services/${me.ids.ens}`, { description: myMark })).status).toBe(200);
      const theirs = await call(them.admin, 'get', `/audit?entity_type=emergency_number&entity_id=${them.ids.ens}`);
      expect(JSON.stringify(theirs.body.entries)).toContain(theirMark);          // their history is not empty
      const own = await call(me.admin, 'get', `/audit?entity_type=emergency_number&entity_id=${me.ids.ens}`);
      expect(own.status).toBe(200);
      expect(JSON.stringify(own.body.entries)).toContain(myMark);
      for (const q of [`entity_type=emergency_number&entity_id=${them.ids.ens}`,
        `entity_type=emergency_number&entity_id=${them.ids.ens}&audit_tenant_id=${them.id}`]) {
        const r = await call(me.admin, 'get', `/audit?${q}`);
        expect(r.status).toBe(200);
        expect(r.body.entries).toEqual([]);
      }
      const all = await call(me.admin, 'get', `/audit?entity_type=emergency_number&limit=500`);
      expect(all.body.entries.length).toBeGreaterThan(0);
      expect(all.body.entries.every((e) => Number(e.tenant_id) === me.id)).toBe(true);
    });

    it('IVR builder reads: own flow shows its numbers; the other tenant\'s flow is 404 and absent from the lists', async () => {
      const own = await call(me.admin, 'get', `/ivr/flows/${me.flowUuid}`);
      expect(own.status).toBe(200);
      expect(ids(own.body.flow.bound_numbers)).toContain(me.ids.ivr);
      expect(ids(own.body.flow.bound_numbers).some((id) => Object.values(them.ids).includes(id))).toBe(false);
      for (const q of forged()) expect((await call(me.admin, 'get', `/ivr/flows/${them.flowUuid}${q}`)).status).toBe(404);
      const list = await call(me.admin, 'get', `/ivr/flows?limit=100&tenant_id=${them.id}`);
      const uuids = list.body.flows.map((f) => f.flow_uuid);
      expect(uuids).toContain(me.flowUuid);
      expect(uuids).not.toContain(them.flowUuid);
      const dep = await call(me.admin, 'get', `/deployment/flows?tenant_id=${them.id}`);
      expect(dep.status).toBe(200);
      expect(dep.body.flows.map((f) => f.flow_uuid)).not.toContain(them.flowUuid);
      const depOwn = dep.body.flows.find((f) => f.flow_uuid === me.flowUuid).bound_numbers;
      expect(depOwn).toContain(me.num.ivr);
      expect(depOwn.some((n) => Object.values(them.num).includes(n))).toBe(false);
      const ens = await call(me.admin, 'get', `/ens/configurations?limit=100&tenant_id=${them.id}`);
      expect(ens.status).toBe(200);
      const cfgs = ens.body.configurations ?? ens.body.data;
      expect(cfgs.map((c) => Number(c.id))).toContain(me.ens);
      expect(cfgs.map((c) => Number(c.id))).not.toContain(them.ens);
    });

    it('IVR builder writes: positive control, then no bind / unbind / delete across tenants (forged tenant_id too)', async () => {
      // positive control on its own data: bind its ENS number to its spare flow, unbind it again (restores the row)
      const ensBefore = snap(await rowOf(me.ids.ens));
      expect((await call(me.admin, 'patch', `/ivr/flows/${me.flow2Uuid}/bind`, { emergency_number_id: me.ids.ens })).status).toBe(200);
      expect(Number((await rowOf(me.ids.ens)).ivr_flow_id)).toBe(me.flow2);
      expect((await call(me.admin, 'patch', `/ivr/flows/${me.flow2Uuid}/unbind`, { emergency_number_id: me.ids.ens })).status).toBe(200);
      expect(snap(await rowOf(me.ids.ens))).toBe(ensBefore);

      const theirs = snap(await rowOf(them.ids.ivr));
      const mine = snap(await rowOf(me.ids.ivr));
      const h = [await historyCount(them.ids.ivr), await historyCount(me.ids.ivr)];
      const body = (id) => ({ emergency_number_id: id, tenant_id: them.id });
      for (const q of forged()) {
        expect((await call(me.admin, 'patch', `/ivr/flows/${them.flowUuid}/bind${q}`, body(me.ids.ivr))).status).toBe(404);    // mine onto theirs
        expect((await call(me.admin, 'patch', `/ivr/flows/${me.flow2Uuid}/bind${q}`, body(them.ids.ivr))).status).toBe(404);   // theirs onto mine
        expect((await call(me.admin, 'patch', `/ivr/flows/${them.flowUuid}/unbind${q}`, body(them.ids.ivr))).status).toBe(404); // theirs off theirs
        expect((await call(me.admin, 'delete', `/ivr/flows/${them.flowUuid}${q}`)).status).toBe(404);
        // a supervisor (allowed to bind / unbind / delete within its tenant, finding F-5) is refused across tenants too
        expect((await call(me.sup, 'patch', `/ivr/flows/${them.flowUuid}/unbind${q}`, body(them.ids.ivr))).status).toBe(404);
        expect((await call(me.sup, 'patch', `/ivr/flows/${me.flow2Uuid}/bind${q}`, body(them.ids.ivr))).status).toBe(404);
        expect((await call(me.sup, 'delete', `/ivr/flows/${them.flowUuid}${q}`)).status).toBe(404);
      }
      expect(snap(await rowOf(them.ids.ivr))).toBe(theirs);
      expect(snap(await rowOf(me.ids.ivr))).toBe(mine);
      expect(await flowDeleted(them.flow)).toBe(false);
      expect([await historyCount(them.ids.ivr), await historyCount(me.ids.ivr)]).toEqual(h);
    });

    it('IVR builder delete: positive control — deletes its own flow and unlinks only its own number', async () => {
      const f = await newFlow(me, 'ZZ Delete me');
      const n = await addNumber(me, freshNumber(), 'IVR', 'ivr_flow_id', f.id);
      const theirs = snap(await rowOf(them.ids.ivr));
      expect((await call(me.admin, 'delete', `/ivr/flows/${f.uuid}`)).status).toBe(200);
      expect(await flowDeleted(f.id)).toBe(true);
      expect((await rowOf(n)).ivr_flow_id).toBeNull();
      expect(snap(await rowOf(them.ids.ivr))).toBe(theirs);
    });
  });
}

// ── Recorded findings pinned as they are today (not changed here) ─────────────────────────────────────────────────
describe('finding F-1: a link to another tenant\'s configuration answers 403, an unknown id 404', () => {
  it('the status tells a tenant admin that the other tenant\'s id exists; no name, tenant or other data is returned', async () => {
    const theirs = await call(T.A.admin, 'put', `/services/${T.A.ids.ivr}`, { ivr_flow_id: T.B.flow });
    const unknown = await call(T.A.admin, 'put', `/services/${T.A.ids.ivr}`, { ivr_flow_id: 2147483000 });
    expect(theirs.status).toBe(403);
    expect(unknown.status).toBe(404);
    const text = JSON.stringify(theirs.body);
    expect(text).not.toContain('ZZ Main menu');
    expect(text).not.toContain(String(T.B.id));
  });
});

// F-3 (fixed): a link that crosses tenants cannot be made through today's APIs (403 above), but one already in the data
// (written before the checks existed, or by hand) is treated as "no service linked": it never shows, counts or changes
// the other tenant's service. Seeded directly in the database. Tenant B's own number on the same services is the control.
describe('F-3: an old cross-tenant link in the data is treated as "no service linked"', () => {
  const L = {};
  beforeAll(async () => {
    L.flow = await newFlow(T.B, 'ZZ Legacy target');
    L.ivrNum = freshNumber();
    L.ensNum = freshNumber();
    L.ivrId = await addNumber(T.A, L.ivrNum, 'IVR', 'ivr_flow_id', L.flow.id);          // A's number → B's IVR
    L.ensId = await addNumber(T.A, L.ensNum, 'ENS', 'ens_configuration_id', T.B.ens);   // A's number → B's ENS
    L.ersId = await addNumber(T.A, freshNumber(), 'ERS', 'ers_configuration_id', T.B.ers);   // A's number → B's ERS
    L.ownIvrNum = freshNumber();
    L.ownIvrId = await addNumber(T.B, L.ownIvrNum, 'IVR', 'ivr_flow_id', L.flow.id);    // control: B's number → B's IVR
  });

  // Guard: the endpoints read below all work for this data.
  it('guard: the endpoints under the known gaps answer 200 and include the seeded flow / configuration', async () => {
    for (const id of [L.ensId, L.ersId]) expect((await call(T.A.admin, 'get', `/services/${id}`)).status).toBe(200);
    const d = await call(T.B.admin, 'get', `/ivr/flows/${L.flow.uuid}`);
    expect(d.status).toBe(200);
    const l = await call(T.B.admin, 'get', '/ivr/flows?limit=100');
    expect(l.status).toBe(200);
    expect(l.body.flows.map((f) => f.flow_uuid)).toContain(L.flow.uuid);
    const dep = await call(T.B.admin, 'get', '/deployment/flows');
    expect(dep.status).toBe(200);
    expect(dep.body.flows.map((f) => f.flow_uuid)).toContain(L.flow.uuid);
    const ens = await call(T.B.admin, 'get', '/ens/configurations?limit=100');
    expect(ens.status).toBe(200);
    expect((ens.body.configurations ?? ens.body.data).map((c) => Number(c.id))).toContain(T.B.ens);
  });

  it('Numbers page and Test a number never name the other tenant\'s configuration', async () => {
    const p = await call(T.A.admin, 'get', '/pbx/numbers');
    expect(JSON.stringify(p.body)).toContain(L.ivrNum);
    expect(JSON.stringify(p.body)).not.toContain('ZZ Legacy target');
    const e = await call(T.A.admin, 'post', '/pbx/numbers/explain', { number: L.ivrNum });
    expect(e.body.found).toBe(true);
    expect(JSON.stringify(e.body)).not.toContain('ZZ Legacy target');
  });

  it('/services does not join the other tenant\'s ENS configuration for the linked number', async () => {
    const r = await call(T.A.admin, 'get', `/services/${L.ensId}`);
    expect(r.status).toBe(200);
    const svc = r.body.service ?? r.body;
    expect(svc.ens_config_id ?? null).toBeNull();            // secure: no configuration of another tenant is joined
  });

  it('/services does not join the other tenant\'s ERS configuration for the linked number', async () => {
    const r = await call(T.A.admin, 'get', `/services/${L.ersId}`);
    expect(r.status).toBe(200);
    expect((r.body.service ?? r.body).ers_config_id ?? null).toBeNull();
  });

  it('/services list: no link id or service of the other tenant on A\'s row; A\'s own ENS row keeps its link (control)', async () => {
    const r = await call(T.A.admin, 'get', '/services');
    expect(r.status).toBe(200);
    const row = (id) => r.body.services.find((x) => Number(x.id) === id);
    expect(row(L.ensId).ens_config_id ?? null).toBeNull();
    expect(row(L.ensId).ens_configuration_id ?? null).toBeNull();
    expect(row(L.ersId).ers_config_id ?? null).toBeNull();
    expect(row(L.ersId).ers_configuration_id ?? null).toBeNull();
    expect(row(L.ivrId).ivr_flow_id ?? null).toBeNull();
    expect(Number(row(T.A.ids.ens).ens_config_id)).toBe(T.A.ens);
    expect(Number(row(T.A.ids.ens).ens_configuration_id)).toBe(T.A.ens);
    expect(Number(row(T.A.ids.ers).ers_config_id)).toBe(T.A.ers);
  });

  it('/services detail: same rule; A\'s own number keeps its link (control)', async () => {
    const cross = await call(T.A.admin, 'get', `/services/${L.ensId}`);
    expect((cross.body.service ?? cross.body).ens_configuration_id ?? null).toBeNull();
    const own = await call(T.A.admin, 'get', `/services/${T.A.ids.ens}`);
    expect(own.status).toBe(200);
    expect(Number((own.body.service ?? own.body).ens_config_id)).toBe(T.A.ens);
    expect(Number((own.body.service ?? own.body).ens_configuration_id)).toBe(T.A.ens);
  });

  it('/services does not name an IVR at all (it returns the link id only)', async () => {
    const r = await call(T.A.admin, 'get', `/services/${L.ivrId}`);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain('ZZ Legacy target');
  });

  it('tenant B\'s IVR detail lists only B\'s own number as bound, not tenant A\'s', async () => {
    const r = await call(T.B.admin, 'get', `/ivr/flows/${L.flow.uuid}`);
    expect(r.status).toBe(200);
    expect(ids(r.body.flow.bound_numbers)).not.toContain(L.ivrId);
    expect(ids(r.body.flow.bound_numbers)).toContain(L.ownIvrId);
  });

  it('tenant B\'s IVR list counts only B\'s own number', async () => {
    const r = await call(T.B.admin, 'get', '/ivr/flows?limit=100');
    expect(r.body.flows.find((f) => f.flow_uuid === L.flow.uuid).bound_number_count).toBe(1);
  });

  it('tenant B\'s deployment list shows only B\'s own number', async () => {
    const r = await call(T.B.admin, 'get', '/deployment/flows');
    const bound = r.body.flows.find((f) => f.flow_uuid === L.flow.uuid).bound_numbers ?? [];
    expect(bound).not.toContain(L.ivrNum);
    expect(bound).toContain(L.ownIvrNum);
  });

  it('tenant B\'s ENS list does not show tenant A\'s number', async () => {
    const r = await call(T.B.admin, 'get', '/ens/configurations?limit=100');
    const cfgs = r.body.configurations ?? r.body.data;
    expect(JSON.stringify(cfgs.find((c) => Number(c.id) === T.B.ens).bound_numbers)).not.toContain(L.ensNum);
    expect(JSON.stringify(cfgs.find((c) => Number(c.id) === T.B.ens).bound_numbers)).toContain(T.B.num.ens);   // control
  });

  it('tenant B deletes its IVR (runs after the read checks above)', async () => {
    expect((await call(T.B.admin, 'delete', `/ivr/flows/${L.flow.uuid}`)).status).toBe(200);
    expect(await flowDeleted(L.flow.id)).toBe(true);
  });

  it('that delete did not change tenant A\'s number (no write in the other tenant); B\'s own number was unlinked', async () => {
    expect(Number((await rowOf(L.ivrId)).ivr_flow_id)).toBe(L.flow.id);
    expect((await rowOf(L.ownIvrId)).ivr_flow_id).toBeNull();
  });
});

// ── Roles and identities that must fail securely ───────────────────────────────────────────────────────────────────
describe('roles and identities', () => {
  it('no token → 401 on every number API', async () => {
    const paths = [['get', '/services'], ['get', `/services/${T.A.ids.ivr}`], ['post', '/services'], ['put', `/services/${T.A.ids.ivr}`],
      ['delete', `/services/${T.A.ids.ivr}`], ['get', '/settings/emergency-numbers'], ['get', '/pbx/numbers'], ['post', '/pbx/numbers/explain'],
      ['get', '/audit'], ['get', '/ivr/flows'], ['get', `/ivr/flows/${T.A.flowUuid}`], ['patch', `/ivr/flows/${T.A.flowUuid}/bind`],
      ['patch', `/ivr/flows/${T.A.flowUuid}/unbind`], ['delete', `/ivr/flows/${T.A.flowUuid}`], ['get', '/deployment/flows'], ['get', '/ens/configurations']];
    for (const [m, p] of paths) expect((await request(server)[m](`/api/v1${p}`)).status, `${m} ${p}`).toBe(401);
  });

  it('viewer: no access to manage numbers (read or write)', async () => {
    for (const [m, p, b] of [['get', '/services'], ['get', '/pbx/numbers'], ['put', `/services/${T.A.ids.ivr}`, { description: 'x' }],
      ['delete', `/services/${T.A.ids.ivr}`], ['post', '/services', { number: freshNumber(), type: 'IVR', ivr_flow_id: T.A.flow }]]) {
      expect((await call(T.A.viewer, m, p, b)).status, `${m} ${p}`).toBe(403);
    }
    expect((await rowOf(T.A.ids.ivr)).deleted_at).toBeNull();
  });

  it('supervisor: cannot add numbers or open the Numbers page; its Bind window shows its own tenant\'s numbers only', async () => {
    expect((await call(T.A.sup, 'post', '/services', { number: freshNumber(), type: 'IVR', ivr_flow_id: T.A.flow })).status).toBe(403);
    expect((await call(T.A.sup, 'get', '/pbx/numbers')).status).toBe(403);
    const bindList = await call(T.A.sup, 'get', `/settings/emergency-numbers?tenant_id=${T.B.id}`);
    expect(bindList.status).toBe(200);
    expect(ids(bindList.body.numbers)).toEqual(expect.arrayContaining(live(T.A)));
    expect(bindList.body.numbers.every((n) => Number(n.tenant_id) === T.A.id)).toBe(true);
  });

  it('a tenant admin whose tenant is missing cannot sign in, so never reaches "all tenants"', async () => {
    // A token without a tenant is refused by tenantScope (unit: tenantIsolation.test.js); here: no token is issued at all.
    await makeUser('orphan', 'ADMIN', null);
    const res = await request(server).post('/api/v1/auth/login').send({ email: mail('orphan'), password: PW });
    expect(res.status).toBe(401);
    expect(res.body.token).toBeUndefined();
  });
});

// ── SUPER_ADMIN: the approved tenant-scope model ───────────────────────────────────────────────────────────────────
describe('SUPER_ADMIN', () => {
  it('All Tenants sees both tenants; ?tenant_id narrows every list; a malformed tenant_id is refused, never widened', async () => {
    const all = ids((await call('sa', 'get', '/services?limit=1000')).body.services);
    expect(all).toEqual(expect.arrayContaining([...live(T.A), ...live(T.B)]));
    const onlyB = ids((await call('sa', 'get', `/services?limit=1000&tenant_id=${T.B.id}`)).body.services);
    expect(onlyB).toEqual(expect.arrayContaining(live(T.B)));
    expect(onlyB.some((id) => Object.values(T.A.ids).includes(id))).toBe(false);
    for (const bad of ['abc', '-1', '0', '1.5']) expect((await call('sa', 'get', `/services?tenant_id=${bad}`)).status, bad).toBe(400);
    const pb = await call('sa', 'get', `/pbx/numbers?tenant_id=${T.B.id}`);
    const pbxB = ids(pb.body.numbers ?? pb.body.items);
    expect(pbxB).toEqual(expect.arrayContaining(live(T.B)));
    expect(pbxB.some((id) => live(T.A).includes(id))).toBe(false);
    const bindB = (await call('sa', 'get', `/settings/emergency-numbers?tenant_id=${T.B.id}`)).body.numbers;
    expect(ids(bindB)).toEqual(expect.arrayContaining(live(T.B)));
    expect(bindB.every((n) => Number(n.tenant_id) === T.B.id)).toBe(true);
  });

  it('reads and edits any tenant\'s number in All Tenants mode; history of each tenant, and the audit tenant filter', async () => {
    expect((await call('sa', 'get', `/services/${T.B.ids.ivr}`)).status).toBe(200);
    expect((await call('sa', 'put', `/services/${T.B.ids.ens}`, { description: 'ZZ SA edit' })).status).toBe(200);
    expect(Number((await rowOf(T.B.ids.ens)).tenant_id)).toBe(T.B.id);
    const h = await call('sa', 'get', `/audit?entity_type=emergency_number&entity_id=${T.B.ids.ens}`);
    expect(JSON.stringify(h.body.entries)).toContain('ZZ SA edit');
    const onlyA = await call('sa', 'get', `/audit?entity_type=emergency_number&audit_tenant_id=${T.A.id}&limit=500`);
    expect(onlyA.body.entries.length).toBeGreaterThan(0);
    expect(onlyA.body.entries.every((e) => Number(e.tenant_id) === T.A.id)).toBe(true);
    expect((await call('sa', 'post', '/pbx/numbers/explain', { number: T.A.num.ivr })).body.found).toBe(true);
  });

  it('with tenant A selected, tenant B\'s number is out of scope for read, edit and remove (404, unchanged)', async () => {
    const before = snap(await rowOf(T.B.ids.ivr));
    const q = `?tenant_id=${T.A.id}`;
    expect((await call('sa', 'get', `/services/${T.B.ids.ivr}${q}`)).status).toBe(404);
    expect((await call('sa', 'put', `/services/${T.B.ids.ivr}${q}`, { description: 'ZZ wrong tenant' })).status).toBe(404);
    expect((await call('sa', 'delete', `/services/${T.B.ids.ivr}${q}`)).status).toBe(404);
    expect(snap(await rowOf(T.B.ids.ivr))).toBe(before);
    // the same for the IVR builder: tenant B's flow is out of scope while tenant A is selected
    const ens = snap(await rowOf(T.B.ids.ens));
    expect((await call('sa', 'patch', `/ivr/flows/${T.B.flow2Uuid}/bind${q}`, { emergency_number_id: T.B.ids.ens })).status).toBe(404);
    expect((await call('sa', 'patch', `/ivr/flows/${T.B.flowUuid}/unbind${q}`, { emergency_number_id: T.B.ids.ivr })).status).toBe(404);
    expect((await call('sa', 'delete', `/ivr/flows/${T.B.flowUuid}${q}`)).status).toBe(404);
    expect(snap(await rowOf(T.B.ids.ens))).toBe(ens);
    expect(snap(await rowOf(T.B.ids.ivr))).toBe(before);
    expect(await flowDeleted(T.B.flow)).toBe(false);
  });

  it('writes need a target tenant; creates, binds, unbinds and removes in each tenant', async () => {
    for (const t of [T.A, T.B]) {
      const n = freshNumber();
      expect((await call('sa', 'post', '/services', { number: n, type: 'ENS', ens_configuration_id: t.ens })).status).toBe(400);
      expect((await call('sa', 'post', '/services', { number: n, type: 'ENS', ens_configuration_id: t.ens, tenant_id: t.id })).status).toBe(201);
      const { rows: [row] } = await query(`SELECT id, tenant_id FROM emergency_numbers WHERE number = $1 AND deleted_at IS NULL`, [n]);
      expect(Number(row.tenant_id)).toBe(t.id);
      expect((await call('sa', 'patch', `/ivr/flows/${t.flow2Uuid}/bind`, { emergency_number_id: row.id })).status).toBe(200);
      expect(Number((await rowOf(row.id)).ivr_flow_id)).toBe(t.flow2);
      expect((await call('sa', 'patch', `/ivr/flows/${t.flow2Uuid}/unbind`, { emergency_number_id: row.id })).status).toBe(200);
      expect((await call('sa', 'delete', `/services/${row.id}`)).status).toBe(204);
      expect((await rowOf(row.id)).deleted_at).not.toBeNull();
    }
  });

  it('no cross-tenant links even in All Tenants mode (create, edit, IVR builder bind)', async () => {
    const n = freshNumber();
    expect((await call('sa', 'post', '/services', { number: n, type: 'IVR', ivr_flow_id: T.A.flow, tenant_id: T.B.id })).status).toBe(403);
    expect((await query(`SELECT 1 FROM emergency_numbers WHERE number = $1`, [n])).rows).toHaveLength(0);
    const before = snap(await rowOf(T.A.ids.ivr));
    expect((await call('sa', 'put', `/services/${T.A.ids.ivr}`, { ivr_flow_id: T.B.flow })).status).toBe(403);
    expect((await call('sa', 'patch', `/ivr/flows/${T.B.flowUuid}/bind`, { emergency_number_id: T.A.ids.ivr })).status).toBe(404);
    expect(snap(await rowOf(T.A.ids.ivr))).toBe(before);
  });
});

// ── Grows with REL-2 / REL-9 ───────────────────────────────────────────────────────────────────────────────────────
describe('not possible yet', () => {
  it.todo('both tenants hold service number 1222; each sees, tests and changes only its own (D-7 pt 8, REL-2)');
  it.todo('both tenants have extension 1001; each reaches only its own (REL-9)');
  it.todo('calls resolve in the caller\'s tenant context, never by number alone (MTT-02 central context resolver)');
  it.todo('internal Lua number lookup: tenant always comes from the number record, never from the request (REL-2)');
});
