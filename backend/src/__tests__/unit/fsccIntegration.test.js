/**
 * M4c — fs-enrs side of the fs-cc business-hours contract:
 *   - fsccClient: URL/header/body shape, 3 s timeout, errors never carry the key
 *   - GET /api/v1/ivr/schedules: real v1 router + real JWT auth; 200 / 503 SCHEDULES_UNAVAILABLE
 *   - schedule usage sync: full enrs list (published IVRs with the step + 'hours' ENS
 *     configurations), fail-soft, skipped when fs-cc is not configured.
 * fs-cc itself is mocked (global fetch); the database is an emulator.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const KEY = 'test-fscc-key-0123456789abcdef';
let dbRows = {};
let dbCalls = [];
vi.mock('../../db/pool.js', () => ({
  query: vi.fn(async (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ');
    dbCalls.push({ s, p });
    if (/FROM ivr_flow_versions v/.test(s)) return { rows: dbRows.flows ?? [] };
    if (/FROM ens_configurations WHERE deleted_at IS NULL AND call_window = 'hours'/.test(s)) {
      if (dbRows.ensError) throw new Error('column "call_window" does not exist');
      return { rows: dbRows.ens ?? [] };
    }
    return { rows: [] };
  }),
  withTransaction: vi.fn(), pool: { connect: vi.fn() },
}));
const logged = [];
vi.mock('../../infrastructure/index.js', () => {
  const rec = (level) => (...a) => logged.push([level, JSON.stringify(a)]);
  return { logger: { info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug') } };
});

// 0d: sessions are not the subject here — every verified token counts as a live session (fixtures/trustedSessions.js).
vi.mock('../../services/sessionService.js', async (orig) => (await import('../fixtures/trustedSessions.js')).trustedSessions(await orig()));

const { config } = await import('../../config/index.js');
const fscc = await import('../../services/fsccClient.js');
const { syncScheduleUsage, buildEnrsUsage, businessHoursScheduleIds, scheduleStartupUsageSync, STARTUP_SYNC_DELAY_MS } = await import('../../services/scheduleUsageSync.js');
const { errorHandler } = await import('../../middleware/asyncHandler.js');
const v1 = (await import('../../routes/v1/index.js')).default;

const app = express();
app.use(express.json());
app.use('/api/v1', v1);
app.use(errorHandler);
const tok = jwt.sign({ id: 3, role: 'VIEWER', tenantId: 10 }, config.jwt.accessSecret, { expiresIn: '15m' });

const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
let fetchCalls;
function stubFetch(impl) {
  fetchCalls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, opts) => { fetchCalls.push({ url, opts }); return impl(url, opts); }));
}
const hanging = (url, opts) => new Promise((_, reject) => {
  opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
});

beforeEach(() => {
  process.env.FSCC_BASE_URL = 'http://cc-backend:4000/';
  process.env.FSCC_INTERNAL_API_KEY = KEY;
  dbRows = {}; dbCalls = []; logged.length = 0;
});
afterEach(() => { vi.unstubAllGlobals(); delete process.env.FSCC_BASE_URL; delete process.env.FSCC_INTERNAL_API_KEY; });

describe('fsccClient', () => {
  it('listSchedules: GET /internal/v1/schedules with X-Internal-Key', async () => {
    stubFetch(() => jsonRes(200, { schedules: [{ id: 2, name: 'Main office', time_zone: 'Asia/Riyadh' }, { id: 'x' }] }));
    expect(await fscc.listSchedules()).toEqual([{ id: 2, name: 'Main office', time_zone: 'Asia/Riyadh' }]);
    expect(fetchCalls[0].url).toBe('http://cc-backend:4000/internal/v1/schedules');
    expect(fetchCalls[0].opts.headers['X-Internal-Key']).toBe(KEY);
    expect(fetchCalls[0].opts.signal).toBeTruthy();
  });

  it('scheduleStatus: state + next_change as a Date; unknown id → FsccNotFoundError', async () => {
    stubFetch((url) => url.endsWith('/schedules/5/status')
      ? jsonRes(200, { id: 5, state: 'holiday', next_change: '2026-12-07T06:00:00.000Z' })
      : jsonRes(404, { error: 'NOT_FOUND' }));
    const st = await fscc.scheduleStatus(5);
    expect(st.state).toBe('holiday');
    expect(st.next_change.toISOString()).toBe('2026-12-07T06:00:00.000Z');
    await expect(fscc.scheduleStatus(6)).rejects.toBeInstanceOf(fscc.FsccNotFoundError);
    await expect(fscc.scheduleStatus('1/../x')).rejects.toMatchObject({ reason: 'bad_schedule_id' });
  });

  it('putUsage: PUT /internal/v1/schedule-usage/enrs with { items }', async () => {
    stubFetch(() => jsonRes(200, { ok: true, count: 1 }));
    await fscc.putUsage([{ schedule_id: 2, kind: 'ens', ref_id: '9', ref_name: 'Drill' }]);
    expect(fetchCalls[0].url).toBe('http://cc-backend:4000/internal/v1/schedule-usage/enrs');
    expect(fetchCalls[0].opts.method).toBe('PUT');
    expect(JSON.parse(fetchCalls[0].opts.body)).toEqual({ items: [{ schedule_id: 2, kind: 'ens', ref_id: '9', ref_name: 'Drill' }] });
  });

  it('times out after 3 s', async () => {
    expect(fscc.FSCC_TIMEOUT_MS).toBe(3000);
    stubFetch(hanging);
    const t0 = Date.now();
    await expect(fscc.listSchedules()).rejects.toMatchObject({ code: 'FSCC_UNAVAILABLE', reason: 'timeout' });
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(2900);
    expect(took).toBeLessThan(6000);
  });

  it('not configured → no request, FsccUnavailableError not_configured', async () => {
    delete process.env.FSCC_INTERNAL_API_KEY;
    stubFetch(() => jsonRes(200, {}));
    expect(fscc.fsccConfigured()).toBe(false);
    await expect(fscc.listSchedules()).rejects.toMatchObject({ reason: 'not_configured' });
    expect(fetchCalls).toHaveLength(0);
  });

  it('errors never carry the key (network error whose message contains it, 401, bad json)', async () => {
    for (const impl of [
      () => { throw new Error(`connect ECONNREFUSED key=${KEY}`); },
      () => jsonRes(401, { error: KEY }),
      () => ({ ok: true, status: 200, json: async () => { throw new Error(KEY); } }),
    ]) {
      stubFetch(impl);
      const err = await fscc.listSchedules().catch(e => e);
      expect(err).toBeInstanceOf(fscc.FsccUnavailableError);
      expect(`${err.message} ${JSON.stringify(err)} ${err.stack}`).not.toContain(KEY);
    }
  });
});

describe('GET /api/v1/ivr/schedules', () => {
  it('no token → 401', async () => {
    stubFetch(() => jsonRes(200, { schedules: [] }));
    expect((await request(app).get('/api/v1/ivr/schedules')).status).toBe(401);
    expect(fetchCalls).toHaveLength(0);
  });

  it('signed-in user → 200 { schedules }', async () => {
    stubFetch(() => jsonRes(200, { schedules: [{ id: 1, name: 'Main office', time_zone: 'UTC' }] }));
    const r = await request(app).get('/api/v1/ivr/schedules').set('Authorization', `Bearer ${tok}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ schedules: [{ id: 1, name: 'Main office', time_zone: 'UTC' }] });
  });

  for (const [name, impl] of [
    ['fs-cc down', () => { throw new TypeError('fetch failed'); }],
    ['fs-cc internal API disabled (503)', () => jsonRes(503, { error: 'INTERNAL_API_DISABLED' })],
    ['wrong key (401)', () => jsonRes(401, { error: 'UNAUTHORIZED' })],
  ]) {
    it(`${name} → 503 SCHEDULES_UNAVAILABLE, key not in body or logs`, async () => {
      stubFetch(impl);
      const r = await request(app).get('/api/v1/ivr/schedules').set('Authorization', `Bearer ${tok}`);
      expect(r.status).toBe(503);
      expect(r.body).toEqual({ error: 'SCHEDULES_UNAVAILABLE' });
      expect(JSON.stringify(logged)).not.toContain(KEY);
    });
  }

  it('fs-cc not configured → 503 without a request', async () => {
    delete process.env.FSCC_BASE_URL;
    stubFetch(() => jsonRes(200, { schedules: [] }));
    const r = await request(app).get('/api/v1/ivr/schedules').set('Authorization', `Bearer ${tok}`);
    expect(r.status).toBe(503);
    expect(fetchCalls).toHaveLength(0);
  });
});

describe('schedule usage sync', () => {
  const graph = (nodes) => ({ entry_node_id: Object.keys(nodes)[0], nodes });

  it('businessHoursScheduleIds: only valid ids of business_hours steps', () => {
    const g = graph({
      a: { type: 'business_hours', schedule_id: 3 }, b: { type: 'business_hours', schedule_id: 3 },
      c: { type: 'business_hours', schedule_id: 0 }, d: { type: 'business_hours' },
      e: { type: 'condition', schedule_id: 9 }, f: { type: 'business_hours', schedule_id: 4 },
    });
    expect([...businessHoursScheduleIds(g)].sort()).toEqual([3, 4]);
    expect([...businessHoursScheduleIds(JSON.stringify(g))].sort()).toEqual([3, 4]);
    expect(businessHoursScheduleIds('not json').size).toBe(0);
  });

  it('builds the FULL list: IVR (latest published version of live flows) + ENS hours configs', async () => {
    dbRows.flows = [
      { flow_uuid: 'u1', name: 'Main IVR', graph: graph({ a: { type: 'business_hours', schedule_id: 3 }, b: { type: 'business_hours', schedule_id: 4 } }) },
    ];
    dbRows.ens = [{ id: 9, name: 'Monthly drill', schedule_id: 3 }];
    const items = await buildEnrsUsage();
    expect(items).toEqual([
      { schedule_id: 3, kind: 'ivr', ref_id: 'u1:3', ref_name: 'Main IVR' },
      { schedule_id: 4, kind: 'ivr', ref_id: 'u1:4', ref_name: 'Main IVR' },
      { schedule_id: 3, kind: 'ens', ref_id: '9', ref_name: 'Monthly drill' },
    ]);
    const ivrSql = dbCalls.find(c => /ivr_flow_versions/.test(c.s)).s;
    expect(ivrSql).toContain('f.deleted_at IS NULL');
    expect(ivrSql).toContain('DISTINCT ON (v.ivr_flow_id)');
    expect(ivrSql).toContain('ORDER BY v.ivr_flow_id, v.version_number DESC');
  });

  it('sends the list to fs-cc', async () => {
    stubFetch(() => jsonRes(200, { ok: true, count: 1 }));
    dbRows.ens = [{ id: 9, name: 'Monthly drill', schedule_id: 3 }];
    await syncScheduleUsage('test');
    expect(fetchCalls).toHaveLength(1);
    expect(JSON.parse(fetchCalls[0].opts.body).items).toHaveLength(1);
  });

  it('an empty list is still sent (clears fs-enrs usage in fs-cc)', async () => {
    stubFetch(() => jsonRes(200, { ok: true, count: 0 }));
    await syncScheduleUsage('test');
    expect(JSON.parse(fetchCalls[0].opts.body)).toEqual({ items: [] });
  });

  it('fail-soft: fs-cc down → resolves, logs a warning without the key', async () => {
    stubFetch(() => { throw new TypeError('fetch failed'); });
    await expect(syncScheduleUsage('test')).resolves.toBeUndefined();
    expect(logged.some(([lvl, a]) => lvl === 'warn' && a.includes('NOT sent'))).toBe(true);
    expect(JSON.stringify(logged)).not.toContain(KEY);
  });

  it('fail-soft: database error (e.g. migration 052 missing) → resolves, no request', async () => {
    stubFetch(() => jsonRes(200, {}));
    dbRows.ensError = true;
    await expect(syncScheduleUsage('test')).resolves.toBeUndefined();
    expect(fetchCalls).toHaveLength(0);
  });

  it('fs-cc not configured → nothing queried, nothing sent', async () => {
    delete process.env.FSCC_BASE_URL;
    stubFetch(() => jsonRes(200, {}));
    await syncScheduleUsage('test');
    expect(fetchCalls).toHaveLength(0);
    expect(dbCalls).toHaveLength(0);
  });

  it('concurrent triggers coalesce into one follow-up run', async () => {
    stubFetch(() => jsonRes(200, { ok: true }));
    const p1 = syncScheduleUsage('a');
    const p2 = syncScheduleUsage('b');
    const p3 = syncScheduleUsage('c');
    await Promise.all([p1, p2, p3]);
    expect(fetchCalls).toHaveLength(2);
  });
});

describe('startup usage sync', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('sends the list once, ~30 s after start, and never keeps the process alive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stubFetch(() => jsonRes(200, { ok: true }));
    expect(STARTUP_SYNC_DELAY_MS).toBe(30_000);
    const t = scheduleStartupUsageSync();
    expect(t.hasRef()).toBe(false);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(fetchCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(fetchCalls).toHaveLength(1));
    expect(fetchCalls[0].url).toContain('/internal/v1/schedule-usage/enrs');
  });

  it('fs-cc down at startup: one attempt, one warning, no retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stubFetch(() => { throw new TypeError('fetch failed'); });
    scheduleStartupUsageSync();
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(logged.filter(([l, a]) => l === 'warn' && a.includes('NOT sent'))).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchCalls).toHaveLength(1);
    expect(logged.filter(([l]) => l === 'warn')).toHaveLength(1);
  });
});
