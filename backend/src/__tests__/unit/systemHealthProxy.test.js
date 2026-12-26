/**
 * OPS-10 — fs-enrs System health: GET /api/v1/system-health passes on what fs-cc's
 * internal API computes. Super admins only; fs-cc down → 503 FSCC_UNAVAILABLE with a
 * short reason (never the key); ?fresh=1 is passed through; 8 s budget.
 * fs-cc itself is mocked (global fetch).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const KEY = 'test-fscc-key-0123456789abcdef';
vi.mock('../../db/pool.js', () => ({ query: vi.fn(async () => ({ rows: [] })), withTransaction: vi.fn(), pool: { connect: vi.fn() } }));
vi.mock('../../infrastructure/index.js', () => {
  const nop = () => {};
  return { logger: { info: nop, warn: nop, error: nop, debug: nop } };
});

// 0d: sessions are not the subject here — every verified token counts as a live session (fixtures/trustedSessions.js).
vi.mock('../../services/sessionService.js', async (orig) => (await import('../fixtures/trustedSessions.js')).trustedSessions(await orig()));

const { config } = await import('../../config/index.js');
const fscc = await import('../../services/fsccClient.js');
const { errorHandler } = await import('../../middleware/asyncHandler.js');
const v1 = (await import('../../routes/v1/index.js')).default;

const app = express();
app.use(express.json());
app.use('/api/v1', v1);
app.use(errorHandler);
const sign = (role) => jwt.sign({ id: 1, role, tenantId: 1 }, config.jwt.accessSecret, { expiresIn: '15m' });

const HEALTH = { checkedAt: '2026-12-12T10:00:00.000Z', server: null, freeswitch: { connected: true }, checks: [{ id: 'fs-running', status: 'ok' }], summary: { ok: 1, warn: 0, bad: 0, off: 0 } };
const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
let calls;
function stubFetch(impl) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, opts) => { calls.push({ url, opts }); return impl(url, opts); }));
}

beforeEach(() => { process.env.FSCC_BASE_URL = 'http://cc-backend:4000'; process.env.FSCC_INTERNAL_API_KEY = KEY; });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); delete process.env.FSCC_BASE_URL; delete process.env.FSCC_INTERNAL_API_KEY; });

describe('GET /api/v1/system-health', () => {
  it('super admin gets fs-cc\'s answer; key sent to fs-cc only', async () => {
    stubFetch(() => jsonRes(200, HEALTH));
    const r = await request(app).get('/api/v1/system-health').set('Authorization', `Bearer ${sign('SUPER_ADMIN')}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual(HEALTH);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(calls[0].url).toBe('http://cc-backend:4000/internal/v1/system-health');
    expect(calls[0].opts.headers['X-Internal-Key']).toBe(KEY);
    expect(JSON.stringify(r.body)).not.toContain(KEY);
  });
  it('?fresh=1 is passed through', async () => {
    stubFetch(() => jsonRes(200, HEALTH));
    await request(app).get('/api/v1/system-health?fresh=1').set('Authorization', `Bearer ${sign('SUPER_ADMIN')}`);
    expect(calls[0].url).toBe('http://cc-backend:4000/internal/v1/system-health?fresh=1');
  });
  it.each(['ADMIN', 'OPERATOR', 'VIEWER'])('%s → 403, fs-cc not asked', async (role) => {
    stubFetch(() => jsonRes(200, HEALTH));
    const r = await request(app).get('/api/v1/system-health').set('Authorization', `Bearer ${sign(role)}`);
    expect(r.status).toBe(403);
    expect(calls).toHaveLength(0);
  });
  it('no sign-in → 401', async () => {
    const r = await request(app).get('/api/v1/system-health');
    expect(r.status).toBe(401);
  });
  it('fs-cc down → 503 FSCC_UNAVAILABLE with a short reason', async () => {
    stubFetch(() => { throw new Error('ECONNREFUSED 10.0.0.1:4000 secret-ish detail'); });
    const r = await request(app).get('/api/v1/system-health').set('Authorization', `Bearer ${sign('SUPER_ADMIN')}`);
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: 'FSCC_UNAVAILABLE', reason: 'network' });
  });
  it('fs-cc not configured → 503 not_configured', async () => {
    delete process.env.FSCC_BASE_URL;
    const r = await request(app).get('/api/v1/system-health').set('Authorization', `Bearer ${sign('SUPER_ADMIN')}`);
    expect(r.body).toEqual({ error: 'FSCC_UNAVAILABLE', reason: 'not_configured' });
  });
  it('a wrong-shaped answer → 503 bad_response', async () => {
    stubFetch(() => jsonRes(200, { hello: 1 }));
    const r = await request(app).get('/api/v1/system-health').set('Authorization', `Bearer ${sign('SUPER_ADMIN')}`);
    expect(r.body.reason).toBe('bad_response');
  });
});

describe('fsccClient.systemHealth time budget', () => {
  it('waits up to 8 s (fs-cc needs ~3.5 s), then gives up with "timeout"', async () => {
    vi.useFakeTimers();
    stubFetch((url, opts) => new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(new Error('aborted')))));
    const p = fscc.systemHealth().catch((e) => e);
    await vi.advanceTimersByTimeAsync(7000);
    let settled = false; p.then(() => { settled = true; });
    await Promise.resolve(); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    const e = await p;
    expect(e).toBeInstanceOf(fscc.FsccUnavailableError);
    expect(e.reason).toBe('timeout');
    expect(fscc.SYSTEM_HEALTH_TIMEOUT_MS).toBe(8000);
  });
});
