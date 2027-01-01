/**
 * W0 PR-A — ENS / ERS PIN security, against the real database and the real internal API.
 * Brief: FS-ENGINEERING/feature-briefs/pbx-w0-pr-a-pin-security.md §5, §7.
 *
 *  PA-1  wrong PINs are counted across calls; the 5th locks that caller out; the correct PIN is refused while
 *        locked; other callers are not affected; audit rows never contain the PIN
 *  PA-2  an empty PIN (probe) never counts; a correct PIN clears earlier wrong attempts; lockouts expire
 *  PA-3  parallel wrong attempts from one caller cannot slip past the count (exactly one lockout)
 *  PA-4  every start path refuses a missing / wrong PIN before anything is created:
 *        ENS campaign/start, start-by-config; ERS incidents, ring-all, overflow/enqueue
 *  PA-5  ERS caller-number check (cli_authentication): unlisted callers refused and audited, listed pass
 *  PA-6  a service under attack is never locked: verifications queue; beyond the queue → busy; listed callers
 *        are not slowed down
 *  PA-7  configuration APIs never return the PIN (pin_set instead); a blank PIN on update keeps it;
 *        "Clear PIN lockouts" is Super Admin only and audited
 *  PA-8  ERS playback allow-list matches full numbers (not the last 9 digits)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import server from '../../../server.js';
import { query } from '../../db/pool.js';
import { PIN_POLICY, __setAttackPauseForTests } from '../../services/pinGuard.js';

const KEY = { 'X-Internal-Key': process.env.INTERNAL_API_KEY || 'test-internal-key' };
const SFX = String(Date.now()).slice(-7);
const PIN = '73519';
const ENS_NUM = `81${SFX}`;
const auth = (t) => ({ Authorization: `Bearer ${t}` });

let tenantId, orgId, ensId, ersId, ersCliId, listedContactId, playbackLineId;
let superToken = '', adminToken = '';
const userIds = [];

async function makeUser(email, role, tid) {
  const hash = await bcrypt.hash('Test1234!', 4);
  const { rows: [u] } = await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
     VALUES ($1,$2,$3,$4,true,'PIN Guard Test') RETURNING id`, [email, hash, role, tid]);
  userIds.push(u.id);
  const res = await request(server).post('/api/v1/auth/login').send({ email, password: 'Test1234!' });
  return res.body.token;
}

const verifyEns = (body) => request(server).post('/api/v1/internal/ens/verify-pin').set(KEY)
  .send({ trigger_number: ENS_NUM, ...body });
const attempts = async (type, id) => (await query(
  `SELECT outcome, caller_key, cleared_at FROM pin_attempts WHERE service_type = $1 AND configuration_id = $2 ORDER BY id`,
  [type, id])).rows;
const audits = async (entity, id) => (await query(
  `SELECT action, details::text AS details FROM audit_logs WHERE entity_type = $1 AND entity_id = $2 ORDER BY id`,
  [entity, String(id)])).rows;
const reset = (type, id) => query(`DELETE FROM pin_attempts WHERE service_type = $1 AND configuration_id = $2`, [type, id]);

beforeAll(async () => {
  ({ rows: [{ id: tenantId }] } = await query(
    `INSERT INTO tenants (name, code) VALUES ($1,$2) RETURNING id`, [`PinGuard-${SFX}`, `PG-${SFX}`]));
  ({ rows: [{ id: orgId }] } = await query(
    `INSERT INTO organizations (name, tenant_id) VALUES ($1,$2) RETURNING id`, [`PinGuardOrg-${SFX}`, tenantId]));
  ({ rows: [{ id: ensId }] } = await query(
    `INSERT INTO ens_configurations (organization_id, tenant_id, name, is_active, pin)
     VALUES ($1,$2,'PIN ENS',true,$3) RETURNING id`, [orgId, tenantId, PIN]));
  await query(`INSERT INTO emergency_numbers (tenant_id, organization_id, number, type, ens_configuration_id, is_active)
               VALUES ($1,$2,$3,'ENS',$4,true)`, [tenantId, orgId, ENS_NUM, ensId]);
  ({ rows: [{ id: ersId }] } = await query(
    `INSERT INTO ers_configurations (name, organization_id, tenant_id, max_concurrent_conferences, is_active, pin)
     VALUES ('PIN ERS',$1,$2,2,true,$3) RETURNING id`, [orgId, tenantId, PIN]));
  ({ rows: [{ id: ersCliId }] } = await query(
    `INSERT INTO ers_configurations (name, organization_id, tenant_id, max_concurrent_conferences, is_active, cli_authentication)
     VALUES ('CLI ERS',$1,$2,2,true,true) RETURNING id`, [orgId, tenantId]));
  ({ rows: [{ id: listedContactId }] } = await query(
    `INSERT INTO emergency_contacts (organization_id, first_name, last_name, mobile_number, extension_number, is_active)
     VALUES ($1,'Listed','Responder',$2,$3,true) RETURNING id`, [orgId, `+96655${SFX}`, `61${SFX}`]));
  await query(`INSERT INTO ers_tier_contacts (ers_configuration_id, tier, contact_id) VALUES ($1,'primary',$2)`, [ersCliId, listedContactId]);
  ({ rows: [{ id: playbackLineId }] } = await query(
    `INSERT INTO ers_playback_lines (ers_configuration_id, authorized_callers, is_active)
     VALUES ($1, $2, true) RETURNING id`, [ersId, [`+96650${SFX}`]]));
  superToken = await makeUser(`pg-super-${SFX}@test.local`, 'SUPER_ADMIN', null);
  adminToken = await makeUser(`pg-admin-${SFX}@test.local`, 'ADMIN', tenantId);
});

afterAll(async () => {
  __setAttackPauseForTests(PIN_POLICY.attackPauseMs);
  await query(`DELETE FROM pin_attempts WHERE configuration_id = ANY($1)`, [[ensId, ersId, ersCliId]]);
  await query(`DELETE FROM ens_campaign_destinations WHERE campaign_id IN (SELECT id FROM ens_campaigns WHERE ens_configuration_id = $1)`, [ensId]).catch(() => {});
  await query(`DELETE FROM ens_campaigns WHERE ens_configuration_id = $1`, [ensId]).catch(() => {});
  await query(`DELETE FROM ers_queues WHERE ers_configuration_id = ANY($1)`, [[ersId, ersCliId]]).catch(() => {});
  await query(`DELETE FROM ers_incident_participants WHERE incident_id IN (SELECT id FROM ers_incidents WHERE ers_configuration_id = ANY($1))`, [[ersId, ersCliId]]).catch(() => {});
  await query(`DELETE FROM ers_incidents WHERE ers_configuration_id = ANY($1)`, [[ersId, ersCliId]]).catch(() => {});
  if (playbackLineId) await query(`DELETE FROM ers_playback_lines WHERE id = $1`, [playbackLineId]).catch(() => {});
  await query(`DELETE FROM ers_tier_contacts WHERE ers_configuration_id = $1`, [ersCliId]).catch(() => {});
  await query(`DELETE FROM emergency_contacts WHERE id = $1`, [listedContactId]).catch(() => {});
  await query(`DELETE FROM emergency_numbers WHERE ens_configuration_id = $1`, [ensId]).catch(() => {});
  await query(`DELETE FROM ens_configurations WHERE id = $1`, [ensId]).catch(() => {});
  await query(`DELETE FROM ers_configurations WHERE id = ANY($1)`, [[ersId, ersCliId]]).catch(() => {});
  await query(`DELETE FROM user_sessions WHERE user_id = ANY($1)`, [userIds]).catch(() => {});
  await query(`DELETE FROM users WHERE id = ANY($1)`, [userIds]).catch(() => {});
});

describe('PA-1 counting across calls and lockout', () => {
  it('5 wrong PINs → locked; correct PIN refused while locked; another caller unaffected; audit without PIN', async () => {
    await reset('ENS', ensId);
    for (let i = 1; i <= 4; i++) {
      const r = await verifyEns({ pin: '1111', caller_number: '+966501112233' });
      expect(r.status).toBe(401);
      expect(r.body.reason).toBe('invalid_pin');
    }
    const fifth = await verifyEns({ pin: '1111', caller_number: '+966501112233' });
    expect(fifth.status).toBe(423);
    expect(fifth.body.reason).toBe('locked');

    const right = await verifyEns({ pin: PIN, caller_number: '+966501112233' });
    expect(right.status).toBe(423);
    expect(right.body.authorized).toBe(false);

    // Same number written another way is the same caller.
    const same = await verifyEns({ pin: PIN, caller_number: '00966501112233' });
    expect(same.status).toBe(423);

    const other = await verifyEns({ pin: PIN, caller_number: '+966509998877' });
    expect(other.status).toBe(200);
    expect(other.body.authorized).toBe(true);

    const rows = await attempts('ENS', ensId);
    expect(rows.filter((r) => r.outcome === 'FAILED')).toHaveLength(5);
    expect(rows.filter((r) => r.outcome === 'LOCKOUT')).toHaveLength(1);

    const a = await audits('ens_configuration', ensId);
    expect(a.filter((x) => x.action === 'PIN_FAILED')).toHaveLength(5);
    expect(a.filter((x) => x.action === 'PIN_LOCKOUT')).toHaveLength(1);
    expect(a.filter((x) => x.action === 'PIN_LOCKED_REFUSED').length).toBeGreaterThanOrEqual(2);
    for (const x of a) {
      expect(x.details).not.toContain(PIN);
      expect(x.details).not.toContain('1111');
    }
  });
});

describe('PA-2 probe, reset on success, anonymous bucket, expiry', () => {
  it('empty PIN → pin_required, nothing counted', async () => {
    await reset('ENS', ensId);
    const r = await verifyEns({ pin: '', caller_number: '+966501112233' });
    expect(r.status).toBe(401);
    expect(r.body.reason).toBe('pin_required');
    expect(await attempts('ENS', ensId)).toHaveLength(0);
  });

  it('a correct PIN clears earlier wrong attempts (4 wrong, right, 4 wrong → not locked)', async () => {
    await reset('ENS', ensId);
    for (let i = 0; i < 4; i++) await verifyEns({ pin: '2', caller_number: '1001' });
    expect((await verifyEns({ pin: PIN, caller_number: '1001' })).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await verifyEns({ pin: '2', caller_number: '1001' })).status).toBe(401);
    expect((await verifyEns({ pin: PIN, caller_number: '1001' })).status).toBe(200);
  });

  it('callers without a number share one anonymous bucket', async () => {
    await reset('ENS', ensId);
    for (let i = 0; i < 5; i++) await verifyEns({ pin: '3' });
    expect((await verifyEns({ pin: PIN, caller_number: '' })).status).toBe(423);
    const keys = new Set((await attempts('ENS', ensId)).map((r) => r.caller_key));
    expect([...keys]).toEqual(['anonymous']);
  });

  it('a lockout ends by itself', async () => {
    await query(`UPDATE pin_attempts SET locked_until = now() - interval '1 second'
                  WHERE service_type = 'ENS' AND configuration_id = $1 AND outcome = 'LOCKOUT'`, [ensId]);
    await query(`UPDATE pin_attempts SET created_at = now() - interval '16 minutes'
                  WHERE service_type = 'ENS' AND configuration_id = $1 AND outcome = 'FAILED'`, [ensId]);
    expect((await verifyEns({ pin: PIN })).status).toBe(200);
  });
});

describe('PA-3 parallel attempts from one caller', () => {
  it('10 wrong PINs at once → exactly 5 counted and one lockout', async () => {
    await reset('ENS', ensId);
    const rs = await Promise.all(Array.from({ length: 10 }, () => verifyEns({ pin: '9', caller_number: '1002' })));
    expect(rs.every((r) => r.status === 401 || r.status === 423)).toBe(true);
    const rows = await attempts('ENS', ensId);
    expect(rows.filter((r) => r.outcome === 'FAILED')).toHaveLength(5);
    expect(rows.filter((r) => r.outcome === 'LOCKOUT')).toHaveLength(1);
  });
});

describe('PA-4 every start path checks the PIN first', () => {
  const internal = (p, body) => request(server).post(`/api/v1/internal${p}`).set(KEY).send(body);

  it('ENS campaign/start: wrong PIN refused, no campaign', async () => {
    await reset('ENS', ensId);
    const before = (await query(`SELECT COUNT(*)::int n FROM ens_campaigns WHERE ens_configuration_id = $1`, [ensId])).rows[0].n;
    const r = await internal('/ens/campaign/start', { trigger_number: ENS_NUM, recording_file: '/rec/x.wav', caller_number: '1003', pin: '0' });
    expect(r.status).toBe(401);
    const after = (await query(`SELECT COUNT(*)::int n FROM ens_campaigns WHERE ens_configuration_id = $1`, [ensId])).rows[0].n;
    expect(after).toBe(before);
  });

  it('ENS start-by-config (IVR node): no PIN → pin_required; right PIN → passes the PIN check', async () => {
    const r = await internal('/ens/campaign/start-by-config', { configuration_id: ensId, ivr_number: ENS_NUM, caller_number: '1003' });
    expect(r.status).toBe(401);
    expect(r.body.reason).toBe('pin_required');
    const ok = await internal('/ens/campaign/start-by-config', { configuration_id: ensId, ivr_number: ENS_NUM, caller_number: '1003', pin: PIN });
    expect([401, 423]).not.toContain(ok.status);
  });

  it('ENS verify-pin by configuration id (IVR node) checks that configuration', async () => {
    const r = await internal('/ens/verify-pin', { configuration_id: ensId, ivr_number: ENS_NUM, pin: PIN, caller_number: '1004' });
    expect(r.status).toBe(200);
    expect(r.body.authorized).toBe(true);
  });

});

describe('PA-5 ERS invocation stays open to anyone (owner 2026-12-31)', () => {
  const internal = (p, body) => request(server).post(`/api/v1/internal${p}`).set(KEY).send(body);
  const ersCount = async (id) => (await query(`SELECT COUNT(*)::int n FROM ers_incidents WHERE ers_configuration_id = $1`, [id])).rows[0].n;

  it('a service WITH a PIN: an unknown caller starts the incident without any PIN; nothing is counted', async () => {
    const before = await ersCount(ersId);
    const r = await internal('/ers/incidents', { configuration_id: ersId, caller_number: '+966599123456', conference_room: `pg_${SFX}`, group_type: 'primary' });
    expect(r.status).toBe(201);
    expect(r.body.incident_uuid).toBeTruthy();
    expect(await ersCount(ersId)).toBe(before + 1);
    expect(await attempts('ERS', ersId)).toHaveLength(0);
  });

  it('"CLI Authentication" ticked: an unlisted caller (or no number) still starts the incident; no refusal audited', async () => {
    const before = await ersCount(ersCliId);
    for (const caller of ['+966599000111', '']) {
      const r = await internal('/ers/incidents', { configuration_id: ersCliId, caller_number: caller || 'unknown', conference_room: `pgc_${SFX}_${before}`, group_type: 'primary' });
      expect(r.status).toBe(201);
    }
    expect(await ersCount(ersCliId)).toBe(before + 2);
    expect((await audits('ers_configuration', ersCliId)).some((a) => a.action === 'ERS_CALLER_REFUSED')).toBe(false);
  });

  it('ring-all and overflow enqueue never ask for a PIN', async () => {
    const ra = await internal('/ers/ring-all', { configuration_id: ersId, tier: 'primary', caller_number: '+966599123456' });
    expect([401, 403, 423, 503]).not.toContain(ra.status);
    expect(ra.body.reason).not.toBe('pin_required');
    const oq = await internal('/ers/overflow/enqueue', { configuration_id: ersId, caller_number: '+966599123456' });
    expect([401, 403, 423, 503]).not.toContain(oq.status);
  });

  it('there is no ERS PIN check endpoint and no ERS lockout action', async () => {
    expect((await internal('/ers/verify-pin', { configuration_id: ersId, pin: PIN })).status).toBe(404);
    const clr = await request(server).post(`/api/v1/ers/configurations/${ersId}/pin-lockouts/clear`).set(auth(superToken));
    expect(clr.status).toBe(404);
  });
});

describe('PA-6 service under attack: slowed down, never locked', () => {
  it('beyond the queue → busy (503, not counted)', async () => {
    __setAttackPauseForTests(300);
    await reset('ENS', ensId);
    // 21 wrong PINs in the last hour from 21 different numbers (rotating caller numbers).
    for (let i = 0; i < PIN_POLICY.attackPerHour + 1; i++) {
      await query(`INSERT INTO pin_attempts (service_type, configuration_id, tenant_id, caller_key, outcome)
                   VALUES ('ENS', $1, $2, $3, 'FAILED')`, [ensId, tenantId, `5000${i}`]);
    }
    const t0 = Date.now();
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => verifyEns({ caller_number: `7000${i}`, pin: PIN })));
    const busy = rs.filter((r) => r.status === 503);
    const okd = rs.filter((r) => r.status === 200);
    expect(busy.length).toBe(6 - PIN_POLICY.maxQueued);
    expect(busy.every((r) => r.body.reason === 'busy')).toBe(true);
    expect(okd.length).toBe(PIN_POLICY.maxQueued);      // the right PIN still works: the service is never locked
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300 * PIN_POLICY.maxQueued - 50);   // one at a time, paused
    const failed = (await attempts('ENS', ensId)).filter((r) => r.outcome === 'FAILED' && !r.cleared_at);
    expect(failed).toHaveLength(PIN_POLICY.attackPerHour + 1);   // busy answers were not counted
    expect((await audits('ens_configuration', ensId)).filter((a) => a.action === 'PIN_ATTACK_ALERT').length).toBeLessThanOrEqual(1);
  });
});

describe('PA-6b under attack: locked callers, one place per caller, verified callers (review round 1)', () => {
  const verifyPin = (caller, pin) => request(server).post('/api/v1/internal/ens/verify-pin').set(KEY)
    .send({ trigger_number: ENS_NUM, caller_number: caller, ...(pin === undefined ? {} : { pin }) });
  const flood = async () => {
    await reset('ENS', ensId);
    for (let i = 0; i < PIN_POLICY.attackPerHour + 1; i++) {
      await query(`INSERT INTO pin_attempts (service_type, configuration_id, tenant_id, caller_key, outcome)
                   VALUES ('ENS', $1, $2, $3, 'FAILED')`, [ensId, tenantId, `5100${i}`]);
    }
  };

  it('a locked-out caller is answered at once and takes no waiting place', async () => {
    __setAttackPauseForTests(400);
    await flood();
    await query(`INSERT INTO pin_attempts (service_type, configuration_id, tenant_id, caller_key, outcome, locked_until)
                 VALUES ('ENS', $1, $2, '7100', 'LOCKOUT', now() + interval '15 minutes')`, [ensId, tenantId]);
    const t0 = Date.now();
    const locked = await Promise.all([1, 2, 3, 4].map(() => verifyPin('7100', PIN)));
    expect(locked.every((r) => r.status === 423 && r.body.reason === 'locked')).toBe(true);
    expect(Date.now() - t0).toBeLessThan(400);                     // no pause, no queue
    const ok = await verifyPin('7101', PIN);                       // the queue is still free for others
    expect(ok.status).toBe(200);
  });

  it('one caller holds at most one waiting place', async () => {
    __setAttackPauseForTests(300);
    await flood();
    const rs = await Promise.all([1, 2, 3].map(() => verifyPin('7200', '00000')));
    expect(rs.filter((r) => r.status === 503 && r.body.reason === 'busy')).toHaveLength(2);
  });

  it('a caller whose PIN was just accepted is not queued again for the start', async () => {
    __setAttackPauseForTests(400);
    await flood();
    expect((await verifyPin('7300', PIN)).status).toBe(200);       // waited once
    const t0 = Date.now();
    const again = await verifyPin('7300', PIN);
    expect(again.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(400);                     // not paused a second time
    expect((await verifyPin('7300', '00000')).status).toBe(401);   // the PIN is still compared
  });
});

describe('PA-6c under attack: trusted callers are never kept out by a full queue (review round 3)', () => {
  const verifyPin = (caller, pin) => request(server).post('/api/v1/internal/ens/verify-pin').set(KEY)
    .send({ trigger_number: ENS_NUM, caller_number: caller, pin });
  const flood = async () => {
    await reset('ENS', ensId);
    for (let i = 0; i < PIN_POLICY.attackPerHour + 1; i++) {
      await query(`INSERT INTO pin_attempts (service_type, configuration_id, tenant_id, caller_key, outcome)
                   VALUES ('ENS', $1, $2, $3, 'FAILED')`, [ensId, tenantId, `5200${i}`]);
    }
  };
  const passed = (type, id, caller, ago = '10 days') => query(
    `INSERT INTO pin_attempts (service_type, configuration_id, tenant_id, caller_key, outcome, created_at)
     VALUES ($1, $2, $3, $4, 'PASSED', now() - $5::interval)`, [type, id, tenantId, caller, ago]);
  // The attacker fills every waiting place with wrong PINs from rotating numbers; returns the pending requests.
  const fillQueue = (tag) => Array.from({ length: PIN_POLICY.maxQueued }, (_, i) => verifyPin(`9${tag}0${i}`, '00000').then((r) => r));
  const settle = async (pending) => { const rs = await Promise.all(pending); expect(rs.every((r) => r.status === 401)).toBe(true); };

  it('a known caller gets in at once while the attacker holds every waiting place; an unknown caller hears busy', async () => {
    __setAttackPauseForTests(600);
    await flood();
    await passed('ENS', ensId, '8100');
    const pending = fillQueue('1');
    await new Promise((r) => setTimeout(r, 50));                  // the attack requests are queued first
    const t0 = Date.now();
    const known = await verifyPin('8100', PIN);
    expect(known.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(600);                    // not queued, not paused
    const unknown = await verifyPin('8101', PIN);                 // documented limit: a first-time caller looks
    expect(unknown.status).toBe(503);                             // exactly like an attacker → shares the queue
    expect(unknown.body.reason).toBe('busy');
    await settle(pending);
  });

  it('a known caller who keeps entering wrong PINs still counts and is still locked out (guarantees kept)', async () => {
    __setAttackPauseForTests(300);
    await flood();
    await passed('ENS', ensId, '8200');
    expect((await verifyPin('8200', '00000')).status).toBe(401);  // 1st wrong PIN: checked at once, counted
    // After one wrong PIN in the window the number is no longer "known": a spoofer gets one guess outside the queue.
    const pending = fillQueue('2');
    await new Promise((r) => setTimeout(r, 50));
    const second = await verifyPin('8200', '00000');
    expect(second.status).toBe(503);                              // back in the (full) queue
    await settle(pending);
    for (let i = 0; i < PIN_POLICY.maxFailures - 1; i++) await verifyPin('8200', '00000');
    const locked = await verifyPin('8200', PIN);                  // the right PIN is refused while locked
    expect(locked.status).toBe(423);
  });

  it('parallel wrong PINs from one spoofed known number: exactly one guess outside the queue (security round 3)', async () => {
    __setAttackPauseForTests(600);
    await flood();
    await passed('ENS', ensId, '8250');
    const pending = fillQueue('6');
    await new Promise((r) => setTimeout(r, 50));
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => verifyPin('8250', '00000')));
    expect(rs.filter((r) => r.status === 401)).toHaveLength(1);   // one guess checked outside the queue
    expect(rs.filter((r) => r.status === 503)).toHaveLength(4);   // the rest went to the (full) queue
    const failed = (await attempts('ENS', ensId)).filter((r) => r.caller_key === '8250' && r.outcome === 'FAILED');
    expect(failed).toHaveLength(1);
    await settle(pending);
  });

  it('a wrong PIN ends the 2-minute "just verified" skip (QA round 3)', async () => {
    __setAttackPauseForTests(600);
    await flood();
    expect((await verifyPin('8270', PIN)).status).toBe(200);     // queued once, then "just verified" + known
    expect((await verifyPin('8270', '00000')).status).toBe(401); // one guess outside the queue
    const pending = fillQueue('7');
    await new Promise((r) => setTimeout(r, 50));
    expect((await verifyPin('8270', '00000')).status).toBe(503); // no longer skips the (full) queue
    await settle(pending);
  });

  it('ENS: a known operator gets in at once while the attacker holds every waiting place', async () => {
    __setAttackPauseForTests(600);
    await reset('ENS', ensId);
    for (let i = 0; i < PIN_POLICY.attackPerHour + 1; i++) {
      await query(`INSERT INTO pin_attempts (service_type, configuration_id, tenant_id, caller_key, outcome)
                   VALUES ('ENS', $1, $2, $3, 'FAILED')`, [ensId, tenantId, `5300${i}`]);
    }
    await passed('ENS', ensId, '8280');
    const pending = Array.from({ length: PIN_POLICY.maxQueued }, (_, i) => verifyEns({ pin: '00000', caller_number: `9800${i}` }).then((r) => r));   // .then sends it now
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    expect((await verifyEns({ pin: PIN, caller_number: '8280' })).status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(600);
    expect((await verifyEns({ pin: PIN, caller_number: '8281' })).status).toBe(503);   // first-time caller: busy
    expect((await Promise.all(pending)).every((r) => r.status === 401)).toBe(true);
  });

  it('a pass older than 90 days does not make a known caller', async () => {
    __setAttackPauseForTests(400);
    await flood();
    await passed('ENS', ensId, '8300', `${PIN_POLICY.knownCallerDays + 1} days`);
    const pending = fillQueue('3');
    await new Promise((r) => setTimeout(r, 50));
    expect((await verifyPin('8300', PIN)).status).toBe(503);
    await settle(pending);
  });

  it('a pass on another service does not count (per service, so per tenant)', async () => {
    __setAttackPauseForTests(400);
    await flood();
    await passed('ERS', ersId, '8400');
    const pending = fillQueue('4');
    await new Promise((r) => setTimeout(r, 50));
    expect((await verifyPin('8400', PIN)).status).toBe(503);
    await settle(pending);
  });

  it('a correct PIN records one known-caller row a day, also under parallel calls; none for anonymous; clear keeps them', async () => {
    __setAttackPauseForTests(PIN_POLICY.attackPauseMs);
    await reset('ENS', ensId);
    const rs = await Promise.all([1, 2, 3].map(() => verifyPin('8600', PIN)));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect((await verifyPin('', PIN)).status).toBe(200);
    let rows = await attempts('ENS', ensId);
    expect(rows.filter((r) => r.outcome === 'PASSED')).toEqual([expect.objectContaining({ caller_key: '8600' })]);
    await verifyPin('8601', '00000');
    const ok = await request(server).post(`/api/v1/ens/configurations/${ensId}/pin-lockouts/clear`).set(auth(superToken));
    expect(ok.status).toBe(200);
    rows = await attempts('ENS', ensId);
    expect(rows.find((r) => r.outcome === 'PASSED').cleared_at).toBeNull();     // known callers survive a clear
    expect(rows.find((r) => r.outcome === 'FAILED').cleared_at).not.toBeNull();
  });
});

describe('PA-7 configuration APIs and Super Admin clear', () => {
  it('GET list and detail never contain the PIN, only pin_set', async () => {
    for (const p of [`/api/v1/ens/configurations/${ensId}`, `/api/v1/ers/configurations/${ersId}`]) {
      const r = await request(server).get(p).set(auth(adminToken));
      expect(r.status).toBe(200);
      expect(r.body).not.toHaveProperty('pin');
      expect(r.body.pin_set).toBe(true);
      expect(JSON.stringify(r.body)).not.toContain(PIN);
    }
    for (const p of ['/api/v1/ens/configurations?limit=200', '/api/v1/ers/configurations?limit=200']) {
      const r = await request(server).get(p).set(auth(superToken));
      expect(r.status).toBe(200);
      expect(JSON.stringify(r.body)).not.toContain(`"pin":`);
    }
  });

  it('PIN must be 4–12 digits on create / update; blank keeps the current PIN (review round 2)', async () => {
    for (const [p, id] of [['ens', ensId], ['ers', ersId]]) {
      for (const bad of ['ab12', '123', '1234567890123', '12 34']) {
        const r = await request(server).put(`/api/v1/${p}/configurations/${id}`).set(auth(adminToken)).send({ pin: bad });
        expect(r.status, `${p} ${bad}`).toBe(400);
        expect(JSON.stringify(r.body)).not.toContain(bad);              // the rejected value is not echoed
      }
      const blank = await request(server).put(`/api/v1/${p}/configurations/${id}`).set(auth(adminToken)).send({ pin: '' });
      expect(blank.status).toBe(200);
      const { rows: [row] } = await query(`SELECT pin FROM ${p}_configurations WHERE id = $1`, [id]);
      expect(row.pin).toBe(PIN);                                        // blank = keep
    }
  });

  it('clear lockouts: tenant ADMIN refused; SUPER_ADMIN clears and it is audited', async () => {
    await reset('ENS', ensId);
    for (let i = 0; i < 5; i++) await verifyEns({ pin: '4', caller_number: '1007' });
    expect((await verifyEns({ pin: PIN, caller_number: '1007' })).status).toBe(423);

    const denied = await request(server).post(`/api/v1/ens/configurations/${ensId}/pin-lockouts/clear`).set(auth(adminToken));
    expect(denied.status).toBe(403);

    const ok = await request(server).post(`/api/v1/ens/configurations/${ensId}/pin-lockouts/clear`).set(auth(superToken));
    expect(ok.status).toBe(200);
    expect(ok.body.cleared).toBeGreaterThanOrEqual(6);
    expect((await verifyEns({ pin: PIN, caller_number: '1007' })).status).toBe(200);
    expect((await audits('ens_configuration', ensId)).some((a) => a.action === 'PIN_LOCKOUTS_CLEARED')).toBe(true);
  });
});

describe('PA-8 ERS playback allow-list: full-number match', () => {
  it('same last 9 digits but another country code → refused; local form → allowed', async () => {
    const ask = (caller) => request(server).get(`/api/v1/internal/ers/playback/authorize?configuration_id=${ersId}&caller=${encodeURIComponent(caller)}`).set(KEY);
    expect((await ask(`+97150${SFX}`)).body.authorized).toBe(false);
    expect((await ask(`050${SFX}`)).body.authorized).toBe(true);
  });
});
