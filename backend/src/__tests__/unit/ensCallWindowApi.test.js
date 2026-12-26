/**
 * ENS configuration API — "When to call" (M4c): call_window / schedule_id validation,
 * what is written, backward compatibility (old bodies → 'any'), and the schedule
 * usage sync trigger. Real ens router + JWT auth; database emulated.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

let calls = [];
vi.mock('../../db/pool.js', () => {
  const query = vi.fn(async (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ');
    calls.push({ s, p });
    if (/^INSERT INTO ens_configurations/.test(s.trim())) {
      return { rows: [{ id: 21, name: p[2], call_window: p[43], schedule_id: p[44] }] };
    }
    if (/^UPDATE ens_configurations SET name/.test(s.trim())) {
      return { rows: [{ id: 21, name: 'X', call_window: p[44] ?? 'any', schedule_id: p[45] }] };
    }
    if (/^UPDATE ens_configurations SET deleted_at/.test(s.trim())) return { rowCount: 1, rows: [] };
    return { rows: [] };
  });
  return { query, withTransaction: vi.fn(), pool: { connect: vi.fn() } };
});
vi.mock('../../services/mediaDependencyService.js', async () => {
  const { query } = await import('../../db/pool.js');
  return { guardedQuery: () => query };
});
vi.mock('../../services/scheduleUsageSync.js', () => ({ syncScheduleUsage: vi.fn() }));

// 0d: sessions are not the subject here — every verified token counts as a live session (fixtures/trustedSessions.js).
vi.mock('../../services/sessionService.js', async (orig) => (await import('../fixtures/trustedSessions.js')).trustedSessions(await orig()));

const { config } = await import('../../config/index.js');
const { errorHandler } = await import('../../middleware/asyncHandler.js');
const { syncScheduleUsage } = await import('../../services/scheduleUsageSync.js');
const ensRouter = (await import('../../routes/v1/ens.js')).default;

const app = express();
app.use(express.json());
app.use('/ens', ensRouter);
app.use(errorHandler);
const ADMIN = { Authorization: `Bearer ${jwt.sign({ id: 3, role: 'ADMIN', tenantId: 10 }, config.jwt.accessSecret)}` };
const BODY = { organization_id: 1, name: 'Monthly drill' };
const insert = () => calls.find(c => c.s.trim().startsWith('INSERT INTO ens_configurations'));
const update = () => calls.find(c => c.s.trim().startsWith('UPDATE ens_configurations SET name'));

beforeEach(() => {
  calls = [];
  vi.mocked(syncScheduleUsage).mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('create', () => {
  it("old body (no call_window) → 'any', schedule NULL, no usage sync (unchanged behaviour)", async () => {
    const r = await request(app).post('/ens/configurations').set(ADMIN).send(BODY);
    expect(r.status).toBe(201);
    expect(insert().s).toContain('is_active, call_window, schedule_id');
    expect(insert().p.slice(-2)).toEqual(['any', null]);
    expect(syncScheduleUsage).not.toHaveBeenCalled();
  });

  it("'hours' + schedule → stored, usage sync sent", async () => {
    const r = await request(app).post('/ens/configurations').set(ADMIN).send({ ...BODY, call_window: 'hours', schedule_id: 3 });
    expect(r.status).toBe(201);
    expect(insert().p.slice(-2)).toEqual(['hours', 3]);
    expect(syncScheduleUsage).toHaveBeenCalledWith('ens_create');
  });

  it("'hours' without a schedule → 400", async () => {
    const r = await request(app).post('/ens/configurations').set(ADMIN).send({ ...BODY, call_window: 'hours' });
    expect(r.status).toBe(400);
    expect(insert()).toBeUndefined();
  });

  it("'any' with a schedule → schedule not stored", async () => {
    await request(app).post('/ens/configurations').set(ADMIN).send({ ...BODY, call_window: 'any', schedule_id: 3 });
    expect(insert().p.slice(-2)).toEqual(['any', null]);
  });

  for (const bad of [{ call_window: 'night' }, { call_window: 'hours', schedule_id: 0 }, { call_window: 'hours', schedule_id: '3' }]) {
    it(`rejects ${JSON.stringify(bad)}`, async () => {
      expect((await request(app).post('/ens/configurations').set(ADMIN).send({ ...BODY, ...bad })).status).toBe(400);
    });
  }
});

describe('update', () => {
  it('body without call_window leaves the window and schedule unchanged', async () => {
    const r = await request(app).put('/ens/configurations/21').set(ADMIN).send({ name: 'Renamed' });
    expect(r.status).toBe(200);
    expect(update().s).toContain('call_window = COALESCE($45::varchar, call_window)');
    expect(update().s).toContain('WHEN $45::varchar IS NULL THEN schedule_id');
    expect(update().p.slice(-2)).toEqual([null, null]);
  });

  it("switch to 'hours' with a schedule → written, usage sync sent", async () => {
    const r = await request(app).put('/ens/configurations/21').set(ADMIN).send({ call_window: 'hours', schedule_id: 5 });
    expect(r.status).toBe(200);
    expect(update().p.slice(-2)).toEqual(['hours', 5]);
    expect(syncScheduleUsage).toHaveBeenCalledWith('ens_update');
  });

  it("switch back to 'any' clears the schedule and resyncs", async () => {
    await request(app).put('/ens/configurations/21').set(ADMIN).send({ call_window: 'any' });
    expect(update().p.slice(-2)).toEqual(['any', null]);
    expect(syncScheduleUsage).toHaveBeenCalledWith('ens_update');
  });

  it("'hours' without a schedule → 400; schedule without call_window → 400", async () => {
    expect((await request(app).put('/ens/configurations/21').set(ADMIN).send({ call_window: 'hours' })).status).toBe(400);
    expect((await request(app).put('/ens/configurations/21').set(ADMIN).send({ schedule_id: 4 })).status).toBe(400);
    expect(update()).toBeUndefined();
  });
});

describe('delete', () => {
  it('resyncs usage', async () => {
    const r = await request(app).delete('/ens/configurations/21').set(ADMIN);
    expect(r.status).toBe(204);
    expect(syncScheduleUsage).toHaveBeenCalledWith('ens_delete');
  });
});
