/**
 * Integration tests — Sprint 0 health endpoints
 *
 * Acceptance criteria:
 *   - GET /health/live returns 200 in < 50ms
 *   - GET /health/ready returns 200 when DB is connected
 *   - GET /metrics is 404 unless METRICS_ENABLED; then Prometheus text to allowed callers
 *   - GET /health/full only from METRICS_ALLOW (default loopback) or with METRICS_TOKEN
 *
 * These tests spin up a minimal Express app with just the health router,
 * without starting the full server (ESL, campaign engine, etc.).
 */

import { describe, it, expect, beforeAll, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';

let app;
let request;

beforeAll(async () => {
  app = express();
  const { default: healthRouter } = await import('../../infrastructure/health/router.js');
  app.use(healthRouter);
  request = supertest(app);
});

describe('GET /health/live', () => {
  it('returns 200', async () => {
    const res = await request.get('/health/live');
    expect(res.status).toBe(200);
  });

  it('returns status: alive', async () => {
    const res = await request.get('/health/live');
    expect(res.body.status).toBe('alive');
  });

  it('responds in under 50ms (no external checks)', async () => {
    const start = Date.now();
    await request.get('/health/live');
    expect(Date.now() - start).toBeLessThan(50);
  });

  it('includes uptime_sec and timestamp', async () => {
    const res = await request.get('/health/live');
    expect(typeof res.body.uptime_sec).toBe('number');
    expect(res.body.uptime_sec).toBeGreaterThanOrEqual(0);
    expect(res.body.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe('GET /health/ready', () => {
  it('returns a JSON body with status, checks, and uptime_sec', async () => {
    const res = await request.get('/health/ready');
    expect([200, 503]).toContain(res.status);
    expect(res.body.checks).toBeDefined();
    expect(res.body.checks.database).toBeDefined();
    expect(typeof res.body.uptime_sec).toBe('number');
  });

  it('database check is present', async () => {
    const res = await request.get('/health/ready');
    expect(res.body.checks.database).toHaveProperty('healthy');
  });

  it('redis check is present', async () => {
    const res = await request.get('/health/ready');
    expect(res.body.checks.redis).toHaveProperty('healthy');
  });

  it('returns 200 when database is healthy', async () => {
    const res = await request.get('/health/ready');
    if (res.body.checks.database.healthy) {
      // DB available in test environment
      expect(res.status).toBe(200);
      expect(['healthy', 'degraded']).toContain(res.body.status);
    } else {
      // DB not available — readiness should be 503
      expect(res.status).toBe(503);
    }
  });
});

describe('GET /health/full', () => {
  it('always returns 200 (even when unhealthy) from loopback', async () => {
    const res = await request.get('/health/full');
    expect(res.status).toBe(200);
  });

  it('includes esl check', async () => {
    const res = await request.get('/health/full');
    expect(res.body.checks.esl).toBeDefined();
  });

  it.each([['X-Forwarded-For', '203.0.113.9'], ['X-Real-IP', '203.0.113.9'], ['Forwarded', 'for=203.0.113.9']])(
    'a proxied request (%s) is refused with 403 and no detail', async (h, v) => {
      const res = await request.get('/health/full').set(h, v);
      expect(res.status).toBe(403);
      expect(res.body.checks).toBeUndefined();
    });
});

describe('proxy headers count when present, even empty', () => {
  it.each(['X-Forwarded-For', 'X-Real-IP', 'Forwarded'])('empty %s → /health/full 403', async (h) => {
    expect((await request.get('/health/full').set(h, '')).status).toBe(403);
  });
  it('access check: an empty header value is still a proxied request', async () => {
    const { createMetricsAccess } = await import('../../infrastructure/health/metricsAccess.js');
    const may = createMetricsAccess({});
    const req = (headers) => ({ headers, socket: { remoteAddress: '127.0.0.1' } });
    expect(may(req({}))).toBe(true);
    for (const h of ['x-forwarded-for', 'x-real-ip', 'forwarded']) expect(may(req({ [h]: '' })), h).toBe(false);
  });
  it('IPv4-mapped callers are checked as IPv4; a ::ffff: allow entry covers the same range as its IPv4 form', async () => {
    const { createMetricsAccess } = await import('../../infrastructure/health/metricsAccess.js');
    const req = (a) => ({ headers: {}, socket: { remoteAddress: a } });
    for (const allow of ['10.0.0.0/8', '::ffff:10.0.0.0/104']) {
      const may = createMetricsAccess({ allow });
      expect(may(req('::ffff:10.1.2.3')), allow).toBe(true);
      expect(may(req('10.1.2.3')), allow).toBe(true);
      expect(may(req('11.1.2.3')), allow).toBe(false);
    }
  });
});

describe('GET /metrics (default: METRICS_ENABLED unset)', () => {
  it('returns 404 like any unknown path, even from loopback', async () => {
    const res = await request.get('/metrics');
    expect(res.status).toBe(404);
    expect(res.text).not.toMatch(/# HELP/);
  });
});

// The router reads METRICS_* once at import: each case builds a fresh one.
async function appWith(env) {
  const keys = ['METRICS_ENABLED', 'METRICS_ALLOW', 'METRICS_TOKEN'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try {
    vi.resetModules();
    const { default: router } = await import('../../infrastructure/health/router.js');
    return supertest(express().use(router));
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

describe('GET /metrics and /health/full with METRICS_* set', () => {
  it('enabled, loopback allowed by default: Prometheus text', async () => {
    const r = await appWith({ METRICS_ENABLED: 'true' });
    const res = await r.get('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    // prom-client default metrics always include process_cpu_seconds_total
    expect(res.text).toMatch(/enrs_process_cpu_seconds_total|# HELP/);
  });

  it('enabled, proxied request from loopback → 404', async () => {
    const r = await appWith({ METRICS_ENABLED: 'true' });
    expect((await r.get('/metrics').set('X-Forwarded-For', '203.0.113.9')).status).toBe(404);
    expect((await r.get('/metrics').set('X-Real-IP', '203.0.113.9')).status).toBe(404);
    expect((await r.get('/metrics').set('Forwarded', 'for=203.0.113.9')).status).toBe(404);
  });

  it('address not allowed: no token → 404/403, wrong token refused, right token allowed (also when proxied)', async () => {
    const r = await appWith({ METRICS_ENABLED: 'true', METRICS_ALLOW: '10.0.0.0/8', METRICS_TOKEN: 's3cr3t-scrape-token' });
    expect((await r.get('/metrics')).status).toBe(404);
    expect((await r.get('/metrics').set('Authorization', 'Bearer wrong')).status).toBe(404);
    expect((await r.get('/health/full')).status).toBe(403);
    expect((await r.get('/health/full').set('Authorization', 'Bearer wrong')).status).toBe(403);
    const ok = await r.get('/metrics').set('Authorization', 'Bearer s3cr3t-scrape-token');
    expect(ok.status).toBe(200);
    expect(ok.text).not.toContain('s3cr3t-scrape-token');
    expect((await r.get('/health/full').set('Authorization', 'Bearer s3cr3t-scrape-token').set('X-Forwarded-For', '203.0.113.9')).status).toBe(200);
  });

  it('a token does not switch /metrics on when METRICS_ENABLED is off', async () => {
    const r = await appWith({ METRICS_TOKEN: 's3cr3t-scrape-token' });
    expect((await r.get('/metrics').set('Authorization', 'Bearer s3cr3t-scrape-token')).status).toBe(404);
    expect((await r.get('/health/full').set('Authorization', 'Bearer s3cr3t-scrape-token')).status).toBe(200);
  });

  it('METRICS_ALLOW=none → token only, loopback refused', async () => {
    const r = await appWith({ METRICS_ENABLED: 'true', METRICS_ALLOW: 'none' });
    expect((await r.get('/metrics')).status).toBe(404);
    expect((await r.get('/health/full')).status).toBe(403);
  });

  it('/health/ready and /health/live are unchanged: open to proxied and non-allowed callers', async () => {
    const r = await appWith({ METRICS_ENABLED: 'true', METRICS_ALLOW: 'none' });
    const ready = await r.get('/health/ready').set('X-Forwarded-For', '203.0.113.9');
    expect([200, 503]).toContain(ready.status);
    expect(ready.body.checks.database).toBeDefined();
    expect((await r.get('/health/live').set('X-Forwarded-For', '203.0.113.9')).status).toBe(200);
  });
});
