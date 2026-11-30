/**
 * IVR draft save/publish safety (PR #5 review findings).
 *   KF-28 — a save with expected_draft_hash takes the media filename locks BEFORE
 *           the flow row lock (global order, mediaDependencyService.js), so it
 *           cannot deadlock with a publish of the same flow.
 *   KF-31 — publish accepts an optional expected_draft_hash; a stale tab gets
 *           409 DRAFT_CONFLICT and nothing is published.
 * Real Postgres (same harness as ivrDraftConflict.test.js).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import server from '../../../server.js';
import { query, pool } from '../../db/pool.js';
import { MEDIA_LOCK_NS } from '../../services/mediaDependencyService.js';

const TS = Date.now();
const EMAIL = 'ivr-ss-admin@test.local';
const LEAF = `zz-ivr-ss-${TS}.wav`;          // a live Media Library file referenced by the flow
let token = '';
let tenantId = null;
let mediaId = null;
let flowUuid = '';
let flowId = null;

const graphWith = (label) => ({
  entry_node_id: 'n1',
  nodes: {
    n1: { type: 'play', audio_url: `/media/${LEAF}`, next: 'n2' },
    n2: { type: 'hangup' },
  },
  _layout: { n1: { x: 100, y: 100, label }, n2: { x: 400, y: 100 } },   // label makes each draft distinct
});

const auth = (r) => r.set('Authorization', `Bearer ${token}`);
const put = (body) => auth(request(server).put(`/api/v1/ivr/flows/${flowUuid}`)).send(body);
const publish = (body = {}) => auth(request(server).post(`/api/v1/ivr/flows/${flowUuid}/publish`)).send(body);
const currentHash = async () => (await auth(request(server).get(`/api/v1/ivr/flows/${flowUuid}`))).body.flow.draft_hash;
const versionCount = async () =>
  (await query(`SELECT COUNT(*)::int AS n FROM ivr_flow_versions WHERE ivr_flow_id = $1`, [flowId])).rows[0].n;

beforeAll(async () => {
  const t = await query(`INSERT INTO tenants (name, code) VALUES ('IVR Save Safety Tenant', $1) RETURNING id`,
    [`ivr-ss-${TS}`]);
  tenantId = t.rows[0].id;
  const hash = await bcrypt.hash('Admin1234!', 12);
  await query(
    `INSERT INTO users (email, password_hash, role, tenant_id, is_active, full_name)
     VALUES ($1, $2, 'ADMIN', $3, true, 'IVR SS Admin')`, [EMAIL, hash, tenantId]);
  const login = await request(server).post('/api/v1/auth/login').send({ email: EMAIL, password: 'Admin1234!' });
  token = login.body.token;

  const { rows: [m] } = await query(
    `INSERT INTO media_files (type, name, path_or_uri, size_bytes, category, tenant_id, is_deployed)
     VALUES ('PROMPT', $1, $2, 64, 'general', $3, false) RETURNING id`,
    [LEAF, `/tmp/${LEAF}`, tenantId]);
  mediaId = m.id;

  const created = await auth(request(server).post('/api/v1/ivr/flows')).send({ name: `Save safety ${TS}` });
  flowUuid = created.body.flow.flow_uuid;
  flowId = created.body.flow.id;
  const first = await put({ graph: graphWith('start') });
  expect(first.status).toBe(200);
});

afterAll(async () => {
  if (flowId) await query(`DELETE FROM ivr_flow_versions WHERE ivr_flow_id = $1`, [flowId]);
  if (flowId) await query(`DELETE FROM ivr_flows WHERE id = $1`, [flowId]);
  if (mediaId) await query(`DELETE FROM media_files WHERE id = $1`, [mediaId]);
  if (tenantId) await query(`DELETE FROM users WHERE tenant_id = $1`, [tenantId]);
  if (tenantId) await query(`DELETE FROM tenants WHERE id = $1`, [tenantId]);
});

describe('KF-31 — publish with a draft fingerprint', () => {
  it('publish with a stale fingerprint is refused (409 DRAFT_CONFLICT), nothing published', async () => {
    const stale = await currentHash();                                         // tab B opened
    const a = await put({ graph: graphWith('tab A'), expected_draft_hash: stale });   // tab A saves
    expect(a.status).toBe(200);
    const before = await versionCount();
    const res = await publish({ change_notes: 'stale tab', expected_draft_hash: stale });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('DRAFT_CONFLICT');
    expect(res.body.message).toMatch(/changed in another window/);
    expect(res.body).toHaveProperty('updated_at');
    expect(res.body.updated_by_email).toBe(EMAIL);
    expect(await versionCount()).toBe(before);
  });

  it('publish with the current fingerprint publishes (201) the stored draft', async () => {
    const h = await currentHash();
    const before = await versionCount();
    const res = await publish({ change_notes: 'current tab', expected_draft_hash: h });
    expect(res.status).toBe(201);
    expect(res.body.version.version_number).toBe(before + 1);
    expect(res.body.version.graph._layout.n1.label).toBe('tab A');
    expect(await versionCount()).toBe(before + 1);
  });

  it('publish without a fingerprint keeps the old behaviour (201)', async () => {
    const before = await versionCount();
    const res = await publish({ change_notes: 'old client' });
    expect(res.status).toBe(201);
    expect(await versionCount()).toBe(before + 1);
  });

  it('a malformed publish fingerprint is rejected by validation (400), nothing published', async () => {
    const before = await versionCount();
    const res = await publish({ expected_draft_hash: 'not-a-hash' });
    expect(res.status).toBe(400);
    expect(await versionCount()).toBe(before);
  });
});

describe('KF-28 — lock order of a save with a draft fingerprint', () => {
  // Deterministic check: hold the flow's media filename lock from another session,
  // start a save with expected_draft_hash, and wait until it blocks on that lock.
  // Correct order (media → row): the save holds NO row lock while it waits.
  // Old order (row → media): the save already holds the row lock → NOWAIT fails.
  it('a save waiting for a media lock does not hold the flow row lock yet', async () => {
    const holder = await pool.connect();
    const probe = await pool.connect();
    let save;
    let res;
    try {
      await holder.query('SELECT pg_advisory_lock($1, hashtext($2))', [MEDIA_LOCK_NS, LEAF.toLowerCase()]);
      const h = await currentHash();
      save = put({ graph: graphWith('lock order'), expected_draft_hash: h }).then((r) => r);   // starts the request

      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        const { rows } = await query(
          `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = $1::oid AND objsubid = 2`,
          [MEDIA_LOCK_NS]);
        waiting = rows.length > 0;
        if (!waiting) await new Promise((r) => setTimeout(r, 50));
      }
      expect(waiting).toBe(true);

      await probe.query('BEGIN');
      let rowLockFree = true;
      try {
        await probe.query('SELECT id FROM ivr_flows WHERE id = $1 FOR UPDATE NOWAIT', [flowId]);
      } catch (err) {
        if (err.code !== '55P03') throw err;
        rowLockFree = false;
      }
      await probe.query('ROLLBACK');
      expect(rowLockFree).toBe(true);
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1, hashtext($2))', [MEDIA_LOCK_NS, LEAF.toLowerCase()]).catch(() => {});
      holder.release();
      probe.release();
      // Always let the started save finish here, so it cannot land in the next test.
      if (save) res = await save;
    }
    expect(res.status).toBe(200);
  });

  it('save-with-fingerprint and publish of the same flow, run together 10 times: never a 500', async () => {
    const allowedPublish = { 201: null, 409: 'DRAFT_CONFLICT', 503: 'MEDIA_CHANGED' };
    for (let round = 0; round < 10; round++) {
      const h = await currentHash();
      const [s, p] = await Promise.all([
        put({ graph: graphWith(`round ${round}`), expected_draft_hash: h }),
        publish({ change_notes: `round ${round}` }),
      ]);
      expect(s.status, `round ${round} save: ${JSON.stringify(s.body)}`).toBe(200);
      expect(Object.keys(allowedPublish).map(Number), `round ${round} publish: ${p.status} ${JSON.stringify(p.body)}`)
        .toContain(p.status);
      if (p.status !== 201) expect(p.body.error).toBe(allowedPublish[p.status]);
    }
  });
});

// Wait until a backend matching `sqlLike` is blocked on a lock (max ~5 s).
async function waitForLockWait(sqlLike) {
  for (let i = 0; i < 100; i++) {
    const { rows } = await query(
      `SELECT 1 FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query LIKE $1 AND pid <> pg_backend_pid()`, [sqlLike]);
    if (rows.length > 0) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

async function waitForMediaLockWait() {
  for (let i = 0; i < 100; i++) {
    const { rows } = await query(
      `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = $1::oid AND objsubid = 2`,
      [MEDIA_LOCK_NS]);
    if (rows.length > 0) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

describe('publish error mapping (review fix round 1)', () => {
  // SEC N2 / ARCH F4: a deadlock in publish is a transient DB_RETRY (503), like save.
  // Forced deadlock: session X holds the flow row lock; publish takes the media lock
  // and waits for the row; X then asks for the media lock. Publish waited first, so
  // its deadlock check fires first and Postgres aborts publish with 40P01.
  it('a deadlocked publish answers 503 DB_RETRY, nothing published', async () => {
    const x = await pool.connect();
    let pub;
    let res;
    let xMedia;
    const before = await versionCount();
    try {
      await x.query('BEGIN');
      await x.query('SELECT id FROM ivr_flows WHERE id = $1 FOR UPDATE', [flowId]);
      pub = publish({ change_notes: 'deadlock' }).then((r) => r);
      expect(await waitForLockWait('%FOR UPDATE OF f%')).toBe(true);        // publish holds media, waits on row
      xMedia = x.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [MEDIA_LOCK_NS, LEAF.toLowerCase()]);
      res = await pub;
      await xMedia;                                                          // granted once publish is aborted
    } finally {
      await x.query('ROLLBACK').catch(() => {});
      x.release();
      if (pub && !res) res = await pub;
    }
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(res.body).toEqual({ error: 'DB_RETRY', message: 'The server was busy. Please try again.' });
    expect(await versionCount()).toBe(before);
  });

  // SEC P1 / ARCH F3: a flow soft-deleted between the first read and the row lock
  // must not get a new version. Runs LAST: it soft-deletes the shared test flow.
  it('a flow soft-deleted while publish waits for its media lock answers 404, nothing published', async () => {
    const holder = await pool.connect();
    let pub;
    let res;
    const before = await versionCount();
    try {
      await holder.query('SELECT pg_advisory_lock($1, hashtext($2))', [MEDIA_LOCK_NS, LEAF.toLowerCase()]);
      pub = publish({ change_notes: 'deleted meanwhile' }).then((r) => r);
      expect(await waitForMediaLockWait()).toBe(true);                       // past fetchFlow + validation
      await query(`UPDATE ivr_flows SET deleted_at = now() WHERE id = $1`, [flowId]);
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1, hashtext($2))', [MEDIA_LOCK_NS, LEAF.toLowerCase()]).catch(() => {});
      holder.release();
      if (pub) res = await pub;
    }
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body).toEqual({ error: 'Flow not found' });
    expect(await versionCount()).toBe(before);
  });
});
