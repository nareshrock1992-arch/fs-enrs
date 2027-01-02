/**
 * Health check router — Sprint 0 infrastructure foundation.
 *
 * GET /health/live   — liveness probe (no external deps; always fast)
 * GET /health/ready  — readiness probe (checks DB + Redis)
 * GET /health/full   — full status with all check details (allowed callers only, below)
 * GET /metrics       — Prometheus text format (off unless METRICS_ENABLED=true)
 *
 * /health/full and /metrics: only from METRICS_ALLOW addresses (default loopback) or with
 * "Authorization: Bearer <METRICS_TOKEN>"; proxied requests are never allowed by address
 * (metricsAccess.js, FS-CC CN-4 model). /health/full refused → 403; /metrics off or
 * refused → 404, like any unknown path. /health/live and /health/ready are unchanged.
 *
 * Mount in server.js:
 *   import healthRouter from './src/infrastructure/health/router.js';
 *   app.use(healthRouter);
 */

import { Router } from 'express';
import { getLivenessStatus, getHealthStatus } from './index.js';
import { metricsText } from '../metrics.js';
import { logger } from '../logger.js';
import { createMetricsAccess, metricsConfigFromEnv, parseAllowList } from './metricsAccess.js';

const log = logger.child({ module: 'health-router' });
const router = Router();

// METRICS_* are read once at start-up (a change needs a restart).
const metricsConfig = metricsConfigFromEnv();
const mayRead = createMetricsAccess(metricsConfig);
if (metricsConfig.enabled || metricsConfig.allow) {
  const { invalid, empty } = parseAllowList(metricsConfig.allow);
  if (invalid.length) log.warn('METRICS_ALLOW: ignored invalid entries', { invalid });
  if (metricsConfig.enabled) log.info(`/metrics on (${empty ? 'no addresses' : 'allowed addresses'}${metricsConfig.token ? ' + token' : ''})`);
}

// GET /health/live — liveness probe
// Should never return 5xx unless the process is fatally broken.
// Kubernetes/PM2 watchdogs call this to decide whether to restart.
router.get('/health/live', (_req, res) => {
  res.status(200).json(getLivenessStatus());
});

// GET /health/ready — readiness probe
// Returns 200 when the process is ready to serve traffic.
// Returns 503 when a required dependency (DB) is unavailable.
// Kubernetes calls this to decide whether to route traffic.
router.get('/health/ready', async (_req, res) => {
  try {
    const status = await getHealthStatus();
    const httpStatus = status.status === 'unhealthy' ? 503 : 200;
    res.status(httpStatus).json(status);
  } catch (err) {
    log.error('Health check threw', { error: err.message });
    res.status(503).json({ status: 'unhealthy', error: err.message });
  }
});

// GET /health/full — detailed status (same as ready but always returns body)
// Intended for operator dashboards — not for automated probes.
router.get('/health/full', async (req, res) => {
  if (!mayRead(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    const status = await getHealthStatus({ probeWriterLock: true });   // PR-E: the lock probe (cached 5 s) only here
    res.status(200).json(status);
  } catch (err) {
    log.error('Health check threw', { error: err.message });
    res.status(200).json({ status: 'unhealthy', error: err.message });
  }
});

// GET /metrics — Prometheus text format. Off by default, and for callers that are not
// allowed: next() → the normal 404. nginx must not proxy /metrics.
router.get('/metrics', async (req, res, next) => {
  if (!metricsConfig.enabled || !mayRead(req)) return next();
  try {
    const body = await metricsText();
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.status(200).send(body);
  } catch (err) {
    res.status(500).send(`# Error: ${err.message}\n`);
  }
});

export default router;
