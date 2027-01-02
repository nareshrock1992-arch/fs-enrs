/**
 * F-3 — a number reaches only its own tenant's IVR, ENS and ERS, at CALL TIME and in the GENERATED phone system file.
 * Brief: FS-ENGINEERING/feature-briefs/pbx-w0-f3-tenant-join-fix.md. Screens and APIs: tenantIsolationNumbers.test.js.
 *
 * Tenant A's numbers are linked (directly in the database, as old data could be) to tenant B's services. Every
 * call-time lookup must answer exactly as for a number with no service ("not configured"), B's PIN is never checked,
 * no campaign starts, and the generated dialplan has no entry for A's number. Tenant B's own numbers (same services)
 * keep working: each refusal has a same-tenant control.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';

process.env.NODE_ENV = 'test';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-32chars-padding!';
const scratch = mkdtempSync(path.join(tmpdir(), 'f3-tenant-link-')).replace(/\\/g, '/');
process.env.FS_CONF_DIR      = `${scratch}/conf`;
process.env.FS_DIALPLAN_DIR  = `${scratch}/dialplan`;
process.env.FS_SCRIPT_DIR    = `${scratch}/scripts`;
process.env.FS_SOUND_DIR     = `${scratch}/sounds`;
process.env.FS_RECORDING_DIR = `${scratch}/recordings`;

vi.mock('../../services/eslService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  connect: vi.fn(),
  eslCommand: vi.fn(async (cmd) => {
    if (cmd === 'reloadxml') return '+OK [Success]';
    if (cmd.startsWith('lua ~')) return 'yes';
    return '';
  }),
  verifyExtensionLoaded: vi.fn(async () => ({ loaded: true, raw: '', attempts: 1 })),
  getConferenceMemberCount: vi.fn(async () => 0),
  originateCampaignCall: vi.fn(async () => ({ ok: true })),
}));

const { default: server } = await import('../../../server.js');
const { query } = await import('../../db/pool.js');
const { deployFlow, redeployAll } = await import('../../services/deploymentEngine.js');
const { logger } = await import('../../infrastructure/index.js');

const KEY = process.env.INTERNAL_API_KEY;
const TS = Date.now();
const S = String(TS).slice(-6);
const PIN = '4321';
const internal = (method, p) => request(server)[method](`/api/v1/internal${p}`).set('X-Internal-Key', KEY);

const A = {}, B = {};
// A's numbers → B's services (the cross-tenant links); B's numbers → B's services (the controls)
const N = {
  aEns: `79${S}1`, aErs: `79${S}2`, aIvr: `79${S}3`, aRejoin: `79${S}4`, aOpen: `79${S}5`, aIvr2: `78${S}1`,
  bEns: `79${S}6`, bErs: `79${S}7`, bIvr: `79${S}8`, bRejoin: `79${S}9`, bOpen: `79${S}0`,
};
let bFlowUuid, bFlowId, b2FlowUuid, b2FlowId, incidentUuid;

beforeAll(async () => {
  for (const [t, key] of [[A, 'a'], [B, 'b']]) {
    t.id = Number((await query(`INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`ZZ F3 ${key} ${TS}`, `f3${key}-${TS}`])).rows[0].id);
    t.org = Number((await query(`INSERT INTO organizations (tenant_id, name) VALUES ($1,'ZZ F3 Org') RETURNING id`, [t.id])).rows[0].id);
  }
  B.ens = Number((await query(
    `INSERT INTO ens_configurations (tenant_id, organization_id, name, pin, blast_clid, is_active) VALUES ($1,$2,'ZZ F3 B alert',$3,'5550009999',true) RETURNING id`,
    [B.id, B.org, PIN])).rows[0].id);
  B.contact = Number((await query(
    `INSERT INTO emergency_contacts (organization_id, first_name, last_name, mobile_number, is_active) VALUES ($1,'ZZF3','Contact',$2,true) RETURNING id`,
    [B.org, `0509${S}`])).rows[0].id);
  await query(`INSERT INTO ens_configuration_contacts (ens_configuration_id, emergency_contact_id) VALUES ($1,$2)`, [B.ens, B.contact]);
  B.ers = Number((await query(
    `INSERT INTO ers_configurations (tenant_id, organization_id, name, is_active) VALUES ($1,$2,'ZZ F3 B response',true) RETURNING id`,
    [B.id, B.org])).rows[0].id);
  const graph = { entry_node_id: 'start', nodes: { start: { type: 'hangup' } } };
  const f = (await query(
    `INSERT INTO ivr_flows (tenant_id, organization_id, name, graph, is_active) VALUES ($1,$2,'ZZ F3 B menu',$3,true) RETURNING id, flow_uuid`,
    [B.id, B.org, JSON.stringify(graph)])).rows[0];
  bFlowId = Number(f.id); bFlowUuid = f.flow_uuid;
  await query(`INSERT INTO ivr_flow_versions (ivr_flow_id, version_number, graph, published_at) VALUES ($1,1,$2,now())`, [bFlowId, JSON.stringify(graph)]);
  // a second B flow that ONLY A's number points at: redeploy-all must not pick it up at all
  const f2 = (await query(
    `INSERT INTO ivr_flows (tenant_id, organization_id, name, graph, is_active) VALUES ($1,$2,'ZZ F3 B orphan menu',$3,true) RETURNING id, flow_uuid`,
    [B.id, B.org, JSON.stringify(graph)])).rows[0];
  b2FlowId = Number(f2.id); b2FlowUuid = f2.flow_uuid;
  await query(`INSERT INTO ivr_flow_versions (ivr_flow_id, version_number, graph, published_at) VALUES ($1,1,$2,now())`, [b2FlowId, JSON.stringify(graph)]);

  const add = (t, number, type, col, val) => query(
    `INSERT INTO emergency_numbers (tenant_id, organization_id, number, type, ${col}, is_active) VALUES ($1,$2,$3,$4,$5,true)`,
    [t.id, t.org, number, type, val]);
  await add(A, N.aEns, 'ENS', 'ens_configuration_id', B.ens);
  await add(A, N.aErs, 'ERS', 'ers_configuration_id', B.ers);
  await add(A, N.aIvr, 'IVR', 'ivr_flow_id', bFlowId);
  await add(A, N.aRejoin, 'REJOIN', 'ers_configuration_id', B.ers);
  await add(A, N.aOpen, 'OPEN_ACCESS', 'ers_configuration_id', B.ers);
  await add(A, N.aIvr2, 'IVR', 'ivr_flow_id', b2FlowId);
  await add(B, N.bEns, 'ENS', 'ens_configuration_id', B.ens);
  await add(B, N.bErs, 'ERS', 'ers_configuration_id', B.ers);
  await add(B, N.bIvr, 'IVR', 'ivr_flow_id', bFlowId);
  await add(B, N.bRejoin, 'REJOIN', 'ers_configuration_id', B.ers);
  await add(B, N.bOpen, 'OPEN_ACCESS', 'ers_configuration_id', B.ers);

  incidentUuid = randomUUID();
  await query(
    `INSERT INTO ers_incidents (incident_uuid, ers_configuration_id, status, caller_number, conference_room, group_type, started_at)
     VALUES ($1,$2,'ACTIVE','5550003333',$3,'primary',now())`, [incidentUuid, B.ers, `ers_${B.ers}_p`]);
});

afterAll(async () => {
  const tenants = [A.id, B.id];
  await query(`DELETE FROM ers_incidents WHERE ers_configuration_id = $1`, [B.ers]).catch(() => {});
  await query(`DELETE FROM ens_campaigns WHERE ens_configuration_id = $1`, [B.ens]).catch(() => {});
  await query(`DELETE FROM pin_attempts WHERE configuration_id = $1`, [B.ens]).catch(() => {});
  await query(`DELETE FROM fs_managed_files WHERE file_path LIKE $1`, [`${scratch}/%`]).catch(() => {});
  await query(`DELETE FROM ivr_flow_deployments WHERE flow_uuid = ANY($1::uuid[])`, [[bFlowUuid, b2FlowUuid]]).catch(() => {});
  await query(`DELETE FROM audit_logs WHERE tenant_id = ANY($1::int[]) OR entity_id = $2`, [tenants, bFlowUuid]).catch(() => {});
  await query(`DELETE FROM emergency_numbers WHERE tenant_id = ANY($1::int[])`, [tenants]);
  await query(`DELETE FROM ivr_flow_versions WHERE ivr_flow_id = ANY($1::int[])`, [[bFlowId, b2FlowId]]);
  await query(`DELETE FROM ivr_flows WHERE id = ANY($1::int[])`, [[bFlowId, b2FlowId]]);
  await query(`DELETE FROM ens_configuration_contacts WHERE ens_configuration_id = $1`, [B.ens]).catch(() => {});
  await query(`DELETE FROM emergency_contacts WHERE id = $1`, [B.contact]).catch(() => {});
  await query(`DELETE FROM ens_configurations WHERE id = $1`, [B.ens]);
  await query(`DELETE FROM ers_configurations WHERE id = $1`, [B.ers]);
  await query(`DELETE FROM organizations WHERE tenant_id = ANY($1::int[])`, [tenants]);
  await query(`DELETE FROM tenants WHERE id = ANY($1::int[])`, [tenants]);
  rmSync(scratch, { recursive: true, force: true });
});

describe('F-3 at call time: ENS', () => {
  it('lookup: A\'s number linked to B\'s ENS is "not found"; B\'s own number works', async () => {
    const cross = await internal('get', `/ens/lookup?number=${N.aEns}`);
    expect(cross.status).toBe(404);
    expect(JSON.stringify(cross.body)).not.toContain('ZZ F3 B alert');
    const own = await internal('get', `/ens/lookup?number=${N.bEns}`);
    expect(own.status).toBe(200);
    expect(Number(own.body.data.configuration_id)).toBe(B.ens);
  });

  it('PIN check: B\'s PIN is never checked for A\'s number (404, even with the right PIN); B\'s number authorises', async () => {
    const cross = await internal('post', '/ens/verify-pin').send({ trigger_number: N.aEns, pin: PIN, caller_number: '5550001111' });
    expect(cross.status).toBe(404);
    expect(cross.body.authorized).not.toBe(true);
    const own = await internal('post', '/ens/verify-pin').send({ trigger_number: N.bEns, pin: PIN, caller_number: '5550001111' });
    expect(own.status).toBe(200);
    expect(own.body.authorized).toBe(true);
  });

  it('wrong PIN on A\'s number: 404 and no PIN attempt is recorded against B\'s service', async () => {
    const count = async () => Number((await query(
      `SELECT COUNT(*)::int AS n FROM pin_attempts WHERE service_type = 'ENS' AND configuration_id = $1`, [B.ens])).rows[0].n);
    const before = await count();
    const r = await internal('post', '/ens/verify-pin').send({ trigger_number: N.aEns, pin: '0000', caller_number: '5550004444' });
    expect(r.status).toBe(404);
    expect(await count()).toBe(before);
  });

  it('campaign start by A\'s number: refused (404) and no campaign is created for B\'s service', async () => {
    const before = Number((await query(`SELECT COUNT(*)::int AS n FROM ens_campaigns WHERE ens_configuration_id = $1`, [B.ens])).rows[0].n);
    const r = await internal('post', '/ens/campaign/start').send({ trigger_number: N.aEns, message_text: 'ZZ F3 test', pin: PIN, caller_number: '5550001111' });
    expect(r.status).toBe(404);
    const after = Number((await query(`SELECT COUNT(*)::int AS n FROM ens_campaigns WHERE ens_configuration_id = $1`, [B.ens])).rows[0].n);
    expect(after).toBe(before);
  });
});

describe('F-3 at call time: ENS campaign start by number, same tenant (control for the new campaign-engine join)', () => {
  it('B\'s own number with B\'s PIN starts exactly one campaign for B\'s service', async () => {
    const count = async () => Number((await query(`SELECT COUNT(*)::int AS n FROM ens_campaigns WHERE ens_configuration_id = $1`, [B.ens])).rows[0].n);
    const before = await count();
    const r = await internal('post', '/ens/campaign/start').send({ trigger_number: N.bEns, recording_file: `${scratch}/recordings/f3.wav`, pin: PIN, caller_number: '5550001111' });
    expect(r.status).toBe(201);
    expect(await count()).toBe(before + 1);
  });
});

describe('F-3 at call time: ERS', () => {
  it('lookup: A\'s number linked to B\'s ERS is "not found"; B\'s own number works', async () => {
    const cross = await internal('get', `/ers/lookup?number=${N.aErs}`);
    expect(cross.status).toBe(404);
    expect(JSON.stringify(cross.body)).not.toContain('ZZ F3 B response');
    const own = await internal('get', `/ers/lookup?number=${N.bErs}`);
    expect(own.status).toBe(200);
    expect(Number(own.body.data.configuration_id)).toBe(B.ers);
  });

  it('rejoin: A\'s REJOIN number finds no service; B\'s REJOIN number finds B\'s service', async () => {
    const cross = await internal('get', `/ers/incidents/rejoin?rejoin_number=${N.aRejoin}&caller=5550002222`);
    expect(cross.body).toMatchObject({ authorized: false, reason: 'no_config' });
    expect(cross.status).toBe(200);
    const own = await internal('get', `/ers/incidents/rejoin?rejoin_number=${N.bRejoin}&caller=5550002222`);
    expect(own.status).toBe(200);
    expect(['not_a_member', 'no_active_incident']).toContain(own.body.reason);   // B's service found (past 'no_config')
  });

  it('open access: A\'s number never joins B\'s active conference; B\'s number does', async () => {
    const cross = await internal('get', `/ers/incidents/open-join?number=${N.aOpen}`);
    expect(cross.status).toBe(404);
    expect(cross.body.conference_room).toBeNull();
    const own = await internal('get', `/ers/incidents/open-join?number=${N.bOpen}`);
    expect(own.status).toBe(200);
    expect(own.body.incident_uuid).toBe(incidentUuid);
  });
});

describe('F-3 at call time: service lookup', () => {
  it('returns service ids only when the service belongs to the number\'s tenant', async () => {
    const cross = await internal('get', `/services/${N.aEns}`);
    expect(cross.status).toBe(200);
    expect(cross.body.ens_configuration_id).toBeNull();
    const crossIvr = await internal('get', `/services/${N.aIvr}`);
    expect(crossIvr.status).toBe(200);
    expect(crossIvr.body.ivr_flow_id).toBeNull();
    const own = await internal('get', `/services/${N.bEns}`);
    expect(own.status).toBe(200);
    expect(Number(own.body.ens_configuration_id)).toBe(B.ens);
  });
});

describe('F-3 in the generated phone system file', () => {
  it('tenant B deploys its IVR: A\'s number gets no entry, B\'s does; B\'s report says nothing about A\'s number', async () => {
    const report = await deployFlow(bFlowUuid, { deployedBy: null, tenantId: B.id });
    const xml = readFileSync(`${scratch}/dialplan/enrs_ivr.xml`, 'utf8');
    expect(xml).toContain(`enrs_ivr_${N.bIvr}`);
    expect(xml).not.toContain(N.aIvr);
    expect(xml).not.toContain(N.aIvr2);
    expect(JSON.stringify(report)).not.toContain(N.aIvr);
    expect(report.warnings.join(' ')).not.toMatch(/different tenants/);   // A's data is not reported to B
  });

  it('redeploy-all (Super Admin): same file rule; the flow only A\'s number points at is not deployed; a count-only warning', async () => {
    const r = await redeployAll();
    expect(['success', 'written_not_loaded']).toContain(r.status);
    const xml = readFileSync(`${scratch}/dialplan/enrs_ivr.xml`, 'utf8');
    expect(xml).toContain(`enrs_ivr_${N.bIvr}`);
    expect(xml).not.toContain(N.aIvr);
    expect(xml).not.toContain(N.aIvr2);
    expect(xml).not.toContain(b2FlowUuid);
    const w = (r.warnings || []).join(' ');
    expect(w).toMatch(/number\(s\) were left out of the phone system file because the number and its IVR belong to different tenants/);
    expect(w).not.toContain(N.aIvr);
  });
});

describe('F-3 logging: each refusal is logged once, with ids only', () => {
  it('ENS and ERS lookups log the number id and both tenants; never the number or a PIN', async () => {
    const spy = vi.spyOn(logger, 'warn');
    try {
      await internal('get', `/ens/lookup?number=${N.aEns}`);
      await internal('get', `/ers/lookup?number=${N.aErs}`);
      const f3 = spy.mock.calls.filter(([, msg]) => /F-3/.test(String(msg)));
      expect(f3).toHaveLength(2);
      for (const [payload] of f3) {
        expect(payload).toMatchObject({ number_tenant: A.id, service_tenant: B.id });
        expect(Number(payload.number_id)).toBeGreaterThan(0);
        const text = JSON.stringify(payload);
        expect(text).not.toContain(N.aEns);
        expect(text).not.toContain(N.aErs);
        expect(text).not.toContain(PIN);
      }
      spy.mockClear();
      await internal('get', `/ens/lookup?number=${N.bEns}`);   // same tenant: nothing logged
      expect(spy.mock.calls.filter(([, msg]) => /F-3/.test(String(msg)))).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});
