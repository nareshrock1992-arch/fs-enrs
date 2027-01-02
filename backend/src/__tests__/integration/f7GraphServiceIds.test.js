/**
 * F-7 — ENS / ERS service ids inside a published IVR flow must belong to the number's tenant, at CALL TIME.
 * Brief: FS-ENGINEERING/feature-briefs/pbx-w0-f7-graph-service-ids.md.
 *
 * Tenant A's number is bound to tenant A's flow. Its newest published version is written directly in the database (as
 * old or edited data could be) with steps that name tenant B's services. The flow fetch (GET /internal/ivr/lookup)
 * must refuse the WHOLE flow with the unbound-number answer; ring-all and overflow enqueue must refuse B's service for
 * A's routed number and never start ringing. Every refusal has a same-tenant control.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';
const scratch = mkdtempSync(path.join(tmpdir(), 'f7-graph-ids-')).replace(/\\/g, '/');
process.env.FS_CONF_DIR      = `${scratch}/conf`;
process.env.FS_DIALPLAN_DIR  = `${scratch}/dialplan`;
process.env.FS_SCRIPT_DIR    = `${scratch}/scripts`;
process.env.FS_SOUND_DIR     = `${scratch}/sounds`;
process.env.FS_RECORDING_DIR = `${scratch}/recordings`;

const esl = vi.hoisted(() => ({ originate: [] }));
vi.mock('../../services/eslService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  connect: vi.fn(),
  eslCommand: vi.fn(async (cmd) => {
    if (/originate/.test(cmd)) esl.originate.push(cmd);
    if (cmd === 'reloadxml') return '+OK [Success]';
    if (cmd.startsWith('lua ~')) return 'yes';
    return '';
  }),
  verifyExtensionLoaded: vi.fn(async () => ({ loaded: true, raw: '', attempts: 1 })),
  getConferenceMemberCount: vi.fn(async () => 0),
  originateCampaignCall: vi.fn(async () => { esl.originate.push('campaign'); return { ok: true }; }),
}));
vi.mock('../../services/ersRingService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  startRingAll: vi.fn(() => {}),
}));

const { default: server } = await import('../../../server.js');
const { query } = await import('../../db/pool.js');
const { deployFlow } = await import('../../services/deploymentEngine.js');
const { startRingAll } = await import('../../services/ersRingService.js');
const { logger } = await import('../../infrastructure/index.js');

const KEY = process.env.INTERNAL_API_KEY;
const TS = Date.now();
const S = String(TS).slice(-6);
const internal = (method, p) => request(server)[method](`/api/v1/internal${p}`).set('X-Internal-Key', KEY);

const A = {}, B = {};
const NUM_A = `77${S}1`;          // A's IVR number (bound to A's flow)
const NUM_UNREG = `77${S}9`;      // not registered anywhere
let flowId, flowUuid, versionId;

const flow = (nodes, entry = Object.keys(nodes)[0]) => ({ entry_node_id: entry, nodes });
const serve = async (graph) => {
  await query(`UPDATE ivr_flow_versions SET graph = $2 WHERE id = $1`, [versionId, JSON.stringify(graph)]);
  return internal('get', `/ivr/lookup?number=${NUM_A}`);
};

beforeAll(async () => {
  for (const [t, key] of [[A, 'a'], [B, 'b']]) {
    t.id = Number((await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`ZZ F7 ${key} ${TS}`, `f7${key}-${TS}`])).rows[0].id);
    t.org = Number((await query(`INSERT INTO organizations (tenant_id, name) VALUES ($1,'ZZ F7 Org') RETURNING id`, [t.id])).rows[0].id);
    t.ens = Number((await query(
      `INSERT INTO ens_configurations (tenant_id, organization_id, name, is_active) VALUES ($1,$2,$3,true) RETURNING id`,
      [t.id, t.org, `ZZ F7 ${key} alert`])).rows[0].id);
    t.ers = Number((await query(
      `INSERT INTO ers_configurations (tenant_id, organization_id, name, is_active) VALUES ($1,$2,$3,true) RETURNING id`,
      [t.id, t.org, `ZZ F7 ${key} response`])).rows[0].id);
    t.ersDeleted = Number((await query(
      `INSERT INTO ers_configurations (tenant_id, organization_id, name, is_active, deleted_at) VALUES ($1,$2,$3,true,now()) RETURNING id`,
      [t.id, t.org, `ZZ F7 ${key} old response`])).rows[0].id);
    t.contact = Number((await query(
      `INSERT INTO emergency_contacts (organization_id, first_name, last_name, mobile_number, is_active) VALUES ($1,'ZZF7',$2,$3,true) RETURNING id`,
      [t.org, key, `8${S}${key === 'a' ? 1 : 2}`])).rows[0].id);
    await query(`INSERT INTO ers_tier_contacts (ers_configuration_id, tier, contact_id) VALUES ($1,'primary',$2)`, [t.ers, t.contact]);
  }
  const start = flow({ h: { type: 'hangup' } });
  const f = (await query(
    `INSERT INTO ivr_flows (tenant_id, organization_id, name, graph, is_active) VALUES ($1,$2,'ZZ F7 A menu',$3,true) RETURNING id, flow_uuid`,
    [A.id, A.org, JSON.stringify(start)])).rows[0];
  flowId = Number(f.id); flowUuid = f.flow_uuid;
  versionId = Number((await query(
    `INSERT INTO ivr_flow_versions (ivr_flow_id, version_number, graph, published_at) VALUES ($1,1,$2,now()) RETURNING id`,
    [flowId, JSON.stringify(start)])).rows[0].id);
  await query(
    `INSERT INTO emergency_numbers (tenant_id, organization_id, number, type, ivr_flow_id, is_active) VALUES ($1,$2,$3,'IVR',$4,true)`,
    [A.id, A.org, NUM_A, flowId]);
});

afterAll(async () => {
  const tenants = [A.id, B.id];
  const ers = [A.ers, B.ers, A.ersDeleted, B.ersDeleted];
  await query(`DELETE FROM ers_queues WHERE ers_configuration_id = ANY($1::int[])`, [ers]).catch(() => {});
  await query(`DELETE FROM ers_incidents WHERE ers_configuration_id = ANY($1::int[])`, [ers]).catch(() => {});
  await query(`DELETE FROM ens_campaigns WHERE ens_configuration_id = ANY($1::int[])`, [[A.ens, B.ens]]).catch(() => {});
  await query(`DELETE FROM pin_attempts WHERE configuration_id = ANY($1::int[])`, [[A.ens, B.ens]]).catch(() => {});
  await query(`DELETE FROM fs_managed_files WHERE file_path LIKE $1`, [`${scratch}/%`]).catch(() => {});
  await query(`DELETE FROM ivr_flow_deployments WHERE flow_uuid = $1`, [flowUuid]).catch(() => {});
  await query(`DELETE FROM audit_logs WHERE tenant_id = ANY($1::int[]) OR entity_id = $2`, [tenants, flowUuid]).catch(() => {});
  await query(`DELETE FROM emergency_numbers WHERE tenant_id = ANY($1::int[])`, [tenants]);
  await query(`DELETE FROM ivr_flow_versions WHERE ivr_flow_id = $1`, [flowId]);
  await query(`DELETE FROM ivr_flows WHERE id = $1`, [flowId]);
  await query(`DELETE FROM ers_tier_contacts WHERE ers_configuration_id = ANY($1::int[])`, [ers]).catch(() => {});
  await query(`DELETE FROM emergency_contacts WHERE id = ANY($1::int[])`, [[A.contact, B.contact]]).catch(() => {});
  await query(`DELETE FROM ens_configurations WHERE id = ANY($1::int[])`, [[A.ens, B.ens]]);
  await query(`DELETE FROM ers_configurations WHERE id = ANY($1::int[])`, [ers]);
  await query(`DELETE FROM organizations WHERE tenant_id = ANY($1::int[])`, [tenants]);
  await query(`DELETE FROM tenants WHERE id = ANY($1::int[])`, [tenants]);
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => { esl.originate.length = 0; vi.mocked(startRingAll).mockClear(); });

// Every IVR step type that names an ENS or ERS service by id.
const STEPS = {
  ers:                (id) => ({ type: 'ers', ers_configuration_id: id, group_type: 'primary' }),
  ers_ring_all:       (id) => ({ type: 'ers_ring_all', ers_configuration_id: id, tier: 'primary' }),
  ers_overflow_check: (id) => ({ type: 'ers_overflow_check', ers_configuration_id: id, branches: { primary: 'h', secondary: 'h', full: 'h' } }),
  ers_overflow_wait:  (id) => ({ type: 'ers_overflow_wait', ers_configuration_id: id, next: 'h' }),
  ens:                (id) => ({ type: 'ens', ens_configuration_id: id }),
  ens_blast_record:   (id) => ({ type: 'ens_blast_record', ens_configuration_id: id }),
};
const kindOf = (type) => (type.startsWith('ers') ? 'ers' : 'ens');

describe('F-7 flow fetch: a flow naming another tenant\'s service is refused as a whole', () => {
  it.each(Object.keys(STEPS))('%s step with tenant B\'s service → 404 (unbound-number answer); with A\'s own → served', async (type) => {
    const theirs = kindOf(type) === 'ers' ? B.ers : B.ens;
    const mine = kindOf(type) === 'ers' ? A.ers : A.ens;
    const refused = await serve(flow({ s: STEPS[type](theirs), h: { type: 'hangup' } }));
    expect(refused.status).toBe(404);
    expect(refused.body).toEqual({ error: 'No published IVR flow bound to this number' });
    expect(JSON.stringify(refused.body)).not.toContain('ZZ F7');

    const graph = flow({ s: STEPS[type](mine), h: { type: 'hangup' } });
    const served = await serve(graph);
    expect(served.status).toBe(200);
    expect(served.body.entry_node_id).toBe('s');
    expect(served.body.nodes.s).toEqual(graph.nodes.s);
  });

  it('a foreign id in a step reached only on a branch still refuses (the whole graph is checked)', async () => {
    const r = await serve(flow({
      m: { type: 'gather', variable_name: 'choice', branches: { 1: 'h', 9: 'x', _default: 'h' } },
      x: STEPS.ers_ring_all(B.ers),
      h: { type: 'hangup' },
    }));
    expect(r.status).toBe(404);
  });

  it('one foreign id among many own ids refuses the flow', async () => {
    const r = await serve(flow({ a: STEPS.ers(A.ers), b: STEPS.ens(A.ens), c: STEPS.ens_blast_record(B.ens), h: { type: 'hangup' } }));
    expect(r.status).toBe(404);
  });

  it('a service id on any node type is checked, not only the known step types', async () => {
    expect((await serve(flow({ c: { type: 'condition', ers_configuration_id: B.ers, true_node: 'h', false_node: 'h' }, h: { type: 'hangup' } }))).status).toBe(404);
  });

  it('an unknown id (no service row: hard delete or hand edit) refuses: it cannot be checked, so it fails closed', async () => {
    expect((await serve(flow({ s: STEPS.ers_ring_all(2147480000), h: { type: 'hangup' } }))).status).toBe(404);
    expect((await serve(flow({ s: STEPS.ens(2147480001), h: { type: 'hangup' } }))).status).toBe(404);
  });

  it.each([['a string', '5'], ['a fraction', 1.5], ['a negative number', -3], ['an object', { id: 1 }], ['too large', 2 ** 40]])(
    'an invalid id (%s) refuses: it cannot be checked', async (_, id) => {
      expect((await serve(flow({ s: { ...STEPS.ers_ring_all(1), ers_configuration_id: id }, h: { type: 'hangup' } }))).status).toBe(404);
      expect((await serve(flow({ s: { ...STEPS.ens(1), ens_configuration_id: id }, h: { type: 'hangup' } }))).status).toBe(404);
    });

  it('an ers step without its own id refuses: it would fall back to a session variable', async () => {
    for (const id of [undefined, null, 0, '']) {
      const node = { ...STEPS.ers(1), ers_configuration_id: id };
      if (id === undefined) delete node.ers_configuration_id;
      expect((await serve(flow({ s: node, h: { type: 'hangup' } }))).status, String(id)).toBe(404);
    }
  });

  it.each(['ers_ring_all', 'ers_overflow_check', 'ers_overflow_wait'])(
    'an unfinished %s step without an id is served as before (publish allows it; it reads no variable)', async (type) => {
      for (const id of [undefined, null, 0, '']) {
        const node = { ...STEPS[type](1), ers_configuration_id: id };
        if (id === undefined) delete node.ers_configuration_id;
        const g = flow({ s: node, h: { type: 'hangup' } });
        const r = await serve(g);
        expect(r.status, String(id)).toBe(200);
        expect(r.body.nodes).toEqual(g.nodes);
      }
    });

  it('session-variable attempt: a flow that sets ers_configuration_id and runs an ERS step without an id is refused', async () => {
    const r = await serve(flow({
      v: { type: 'set_variable', variable: 'ers_configuration_id', value: String(B.ers), next: 'e' },
      e: { type: 'ers', ers_config_var: 'ers_configuration_id', group_type: 'primary' },
      h: { type: 'hangup' },
    }));
    expect(r.status).toBe(404);
  });

  it('an ENS step without an id (variable / dialled number) is still served: the backend checks it at call time (IVR-12)', async () => {
    const g = flow({ e: { type: 'ens', ens_config_var: 'ens_configuration_id' }, b: { type: 'ens_blast_record' }, h: { type: 'hangup' } });
    const r = await serve(g);
    expect(r.status).toBe(200);
    expect(r.body.nodes).toEqual(g.nodes);
  });

  it('a soft-deleted service is judged by its tenant: own → served (the step fails as before); other tenant → refused', async () => {
    expect((await serve(flow({ s: STEPS.ers_ring_all(A.ersDeleted), h: { type: 'hangup' } }))).status).toBe(200);
    expect((await serve(flow({ s: STEPS.ers_ring_all(B.ersDeleted), h: { type: 'hangup' } }))).status).toBe(404);
  });

  it('a flow with no ENS / ERS steps is served unchanged', async () => {
    const g = flow({ p: { type: 'say', text: 'Hello', next: 'h' }, h: { type: 'hangup' } });
    const r = await serve(g);
    expect(r.status).toBe(200);
    expect(r.body.nodes).toEqual(g.nodes);
  });

  it('a refusal is logged with ids and the reason only: no number, no PIN, no names', async () => {
    const warn = vi.spyOn(logger, 'warn');
    try {
      await serve(flow({ s: STEPS.ers_ring_all(B.ers), e: STEPS.ens(2147480001), h: { type: 'hangup' } }));
      const f7 = warn.mock.calls.filter(([, msg]) => /F-7/.test(String(msg)));
      expect(f7.map(([o]) => o.reason).sort()).toEqual(['foreign', 'unknown']);
      const foreign = f7.find(([o]) => o.reason === 'foreign')[0];
      expect(foreign).toMatchObject({ module: 'ivr-internal', flow_uuid: flowUuid, number_tenant: A.id, node_id: 's',
        kind: 'ers', service_id: B.ers, service_tenant: B.id });
      const text = JSON.stringify(f7);
      expect(text).not.toContain(NUM_A);
      expect(text).not.toContain('ZZ F7');
    } finally { warn.mockRestore(); }
  });

  // Characterization: the flow fetch itself never dials (old code neither); the proof that nothing rings is the 404 above
  // plus the ring-all / enqueue refusals below.
  it('nothing is dialled while a refused flow is fetched', async () => {
    await serve(flow({ s: STEPS.ers_ring_all(B.ers), h: { type: 'hangup' } }));
    expect(esl.originate).toEqual([]);
    expect(startRingAll).not.toHaveBeenCalled();
  });
});

describe('F-7 ENS session-variable path: an ENS step without an id still cannot reach B\'s service', () => {
  it('start-by-config with B\'s ENS (as if a flow set ens_configuration_id) and A\'s routed number → 403, no campaign, no call', async () => {
    const before = Number((await query(`SELECT COUNT(*) AS n FROM ens_campaigns WHERE ens_configuration_id = $1`, [B.ens])).rows[0].n);
    const r = await internal('post', '/ens/campaign/start-by-config')
      .send({ configuration_id: B.ens, ivr_number: NUM_A, caller_number: '5550003333' });
    expect(r.status).toBe(403);
    expect(Number((await query(`SELECT COUNT(*) AS n FROM ens_campaigns WHERE ens_configuration_id = $1`, [B.ens])).rows[0].n)).toBe(before);
    expect(esl.originate).toEqual([]);
  });

  it('verify-pin by configuration id with B\'s ENS and A\'s routed number → 403 (B\'s PIN is never checked)', async () => {
    const r = await internal('post', '/ens/verify-pin')
      .send({ configuration_id: B.ens, ivr_number: NUM_A, pin: '0000', caller_number: '5550003333' });
    expect(r.status).toBe(403);
    expect(r.body.authorized).not.toBe(true);
  });
});

describe('F-7 ring-all: B\'s service cannot ring for A\'s routed number', () => {
  const ringAll = (configuration_id, emergency_number) => internal('post', '/ers/ring-all')
    .send({ configuration_id, tier: 'primary', caller_number: '5550001111', ...(emergency_number !== undefined ? { emergency_number } : {}) });
  const incidents = async (id) => Number((await query(`SELECT COUNT(*) AS n FROM ers_incidents WHERE ers_configuration_id = $1`, [id])).rows[0].n);

  it('B\'s configuration with A\'s registered number → 404, no incident, no ringing, no originate', async () => {
    const before = await incidents(B.ers);
    const r = await ringAll(B.ers, NUM_A);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ success: false, error: 'ERS configuration not found' });
    expect(await incidents(B.ers)).toBe(before);
    expect(startRingAll).not.toHaveBeenCalled();
    expect(esl.originate).toEqual([]);
  });

  it('A\'s own configuration with A\'s number rings as before', async () => {
    const r = await ringAll(A.ers, NUM_A);
    expect(r.status).toBe(201);
    expect(startRingAll).toHaveBeenCalledTimes(1);
    expect(vi.mocked(startRingAll).mock.calls[0][0]).toMatchObject({ configId: A.ers, tenantId: A.id });
  });

  it('no routed number, or an unregistered one: unchanged (older scripts, test callers)', async () => {
    for (const n of [undefined, null, '', NUM_UNREG]) {
      vi.mocked(startRingAll).mockClear();
      await query(`UPDATE ers_incidents SET status = 'COMPLETED' WHERE ers_configuration_id = $1`, [B.ers]);
      const r = await ringAll(B.ers, n);
      expect(r.status, String(n)).toBe(201);
      expect(startRingAll, String(n)).toHaveBeenCalledTimes(1);
    }
  });

  it('A\'s number written with spaces or dashes is still recognised (normalised like the flow fetch) → refused', async () => {
    const spaced = `${NUM_A.slice(0, 4)} ${NUM_A.slice(4)}`;
    for (const n of [` ${NUM_A} `, spaced, `${NUM_A.slice(0, 4)}-${NUM_A.slice(4)}`]) {
      expect((await ringAll(B.ers, n)).status, n).toBe(404);
    }
    expect(startRingAll).not.toHaveBeenCalled();
  });

  // One number in two tenants cannot happen: emergency_numbers.number is UNIQUE across tenants (schema.sql).

  it('an inactive or deleted registration of A\'s number does not count (treated as unregistered)', async () => {
    const old = `77${S}6`;
    await query(`INSERT INTO emergency_numbers (tenant_id, organization_id, number, type, is_active) VALUES ($1,$2,$3,'ERS',false)`, [A.id, A.org, old]);
    await query(`UPDATE ers_incidents SET status = 'COMPLETED' WHERE ers_configuration_id = $1`, [B.ers]);
    expect((await ringAll(B.ers, old)).status).toBe(201);
    await query(`UPDATE emergency_numbers SET is_active = true, deleted_at = now() WHERE number = $1`, [old]);
    await query(`UPDATE ers_incidents SET status = 'COMPLETED' WHERE ers_configuration_id = $1`, [B.ers]);
    expect((await ringAll(B.ers, old)).status).toBe(201);
    await query(`DELETE FROM emergency_numbers WHERE number = $1`, [old]);
  });

  it('the refusal log carries ids only: no caller number, no routed number', async () => {
    const warn = vi.spyOn(logger, 'warn');
    try {
      await ringAll(B.ers, NUM_A);
      await internal('post', '/ers/overflow/enqueue').send({ configuration_id: B.ers, caller_number: '5550001111', destination_number: NUM_A });
      const f7 = warn.mock.calls.filter(([, msg]) => /F-7/.test(String(msg)));
      expect(f7).toHaveLength(2);
      for (const [o] of f7) expect(o).toEqual({ module: 'ers-internal', configuration_id: B.ers, service_tenant: B.id });
      const text = JSON.stringify(f7);
      expect(text).not.toContain(NUM_A);
      expect(text).not.toContain('5550001111');
    } finally { warn.mockRestore(); }
  });
});

describe('F-7 overflow enqueue: B\'s service cannot queue a call routed on A\'s number', () => {
  const enqueue = (configuration_id, destination_number) => internal('post', '/ers/overflow/enqueue')
    .send({ configuration_id, caller_number: '5550002222', ...(destination_number !== undefined ? { destination_number } : {}) });
  const queued = async (id) => Number((await query(`SELECT COUNT(*) AS n FROM ers_queues WHERE ers_configuration_id = $1`, [id])).rows[0].n);

  it('B\'s configuration with A\'s registered number → 404, no queue row, no incident', async () => {
    const q = await queued(B.ers);
    const i = Number((await query(`SELECT COUNT(*) AS n FROM ers_incidents WHERE ers_configuration_id = $1`, [B.ers])).rows[0].n);
    const r = await enqueue(B.ers, NUM_A);
    expect(r.status).toBe(404);
    expect(await queued(B.ers)).toBe(q);
    expect(Number((await query(`SELECT COUNT(*) AS n FROM ers_incidents WHERE ers_configuration_id = $1`, [B.ers])).rows[0].n)).toBe(i);
    expect(esl.originate).toEqual([]);
  });

  it('A\'s own configuration with A\'s number queues as before', async () => {
    const r = await enqueue(A.ers, NUM_A);
    expect(r.status).toBeLessThan(300);
    expect(r.body.queue_id).toBeTruthy();
  });

  it('no routed number, or an unregistered one: unchanged', async () => {
    for (const n of [undefined, null, NUM_UNREG]) {
      const r = await enqueue(B.ers, n);
      expect(r.status, String(n)).toBeLessThan(300);
    }
  });
});

describe('F-7 deploy: a flow naming another tenant\'s service is not deployed (pins today\'s behaviour)', () => {
  it('deployFlow refuses the foreign ERS id', async () => {
    await query(`UPDATE ivr_flow_versions SET graph = $2 WHERE id = $1`,
      [versionId, JSON.stringify(flow({ s: STEPS.ers_ring_all(B.ers), h: { type: 'hangup' } }))]);
    const report = await deployFlow(flowUuid, { deployedBy: null, tenantId: A.id }).catch((e) => ({ thrown: e }));
    const text = JSON.stringify(report.thrown ? { message: report.thrown.message, details: report.thrown.details } : report);
    if (!report.thrown) {
      expect(report.status).toBe('failed');
      expect(report.steps.find((st) => st.name === 'validate_graph')?.status).toBe('failed');
    }
    expect(text).toMatch(/ers_configuration_id \d+ not found or wrong tenant/);
    expect(esl.originate).toEqual([]);
  });
});
