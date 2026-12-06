/**
 * waitForDatabase — keep trying to reach PostgreSQL for a bounded time before giving up.
 *
 * Why: on a brand-new database the official postgres image initialises, stops and restarts
 * once. A backend container that starts in that gap gets ECONNREFUSED. Without a retry the
 * startup migration exits, Docker marks the backend unhealthy and `docker compose up -d`
 * fails ("dependency failed to start"). Waiting ~60 s covers the restart gap.
 *
 * Errors that will never fix themselves by waiting (wrong password, unknown database or
 * role) stop immediately so the admin sees the real problem at once.
 *
 * Everything time-related is injectable so the unit test runs instantly.
 */

// PostgreSQL SQLSTATE codes that waiting cannot fix.
//   28P01 invalid_password · 28000 invalid_authorization_specification · 3D000 invalid_catalog_name
const PERMANENT_CODES = new Set(['28P01', '28000', '3D000']);

export const DEFAULT_WAIT_MS     = 60_000;
export const DEFAULT_INTERVAL_MS = 2_000;

export function isPermanentDbError(err) {
  return Boolean(err && PERMANENT_CODES.has(err.code));
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object}   opts
 * @param {Function} opts.check       async () => void; throws while the database is not reachable
 * @param {object}   opts.log         logger with info/warn/error
 * @param {number}  [opts.maxWaitMs]  total time to keep trying (default 60 s)
 * @param {number}  [opts.intervalMs] pause between attempts (default 2 s)
 * @param {Function}[opts.sleep]      injectable sleep(ms)
 * @param {Function}[opts.now]        injectable clock () => ms
 * @returns {Promise<{ ok: true, attempts: number } | { ok: false, attempts: number, error: Error, permanent: boolean }>}
 */
export async function waitForDatabase({
  check,
  log,
  maxWaitMs  = DEFAULT_WAIT_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  sleep      = realSleep,
  now        = Date.now,
}) {
  const deadline = now() + maxWaitMs;
  let attempts = 0;

  for (;;) {
    attempts++;
    try {
      await check();
      if (attempts > 1) log.info('Database is reachable', { attempts });
      return { ok: true, attempts };
    } catch (err) {
      const reason = err?.code || err?.message || 'unknown error';

      if (isPermanentDbError(err)) {
        log.error('Database refused the connection — not retrying', { reason, message: err.message });
        return { ok: false, attempts, error: err, permanent: true };
      }

      const remainingMs = deadline - now();
      if (remainingMs <= 0) {
        log.error('Database still not reachable — giving up', {
          reason, attempts, waitedSeconds: Math.round(maxWaitMs / 1000),
        });
        return { ok: false, attempts, error: err, permanent: false };
      }

      const pauseMs = Math.min(intervalMs, remainingMs);
      log.warn('Database not reachable yet — will retry', {
        reason, attempt: attempts,
        retryInSeconds: Math.round(pauseMs / 100) / 10,
        secondsLeft: Math.round(remainingMs / 1000),
      });
      await sleep(pauseMs);
    }
  }
}
