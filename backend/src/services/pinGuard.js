// ── PIN guard: the one place that checks an ENS operator PIN ─────────────────
//
// W0 PR-A (owner-approved 2026-12-28): FS-ENGINEERING/feature-briefs/pbx-w0-pr-a-pin-security.md §4–§5.
// ERS invocation is open to anyone and never calls this (owner 2026-12-31: anyone may report an emergency; the ERS
// PIN / caller settings are not applied to invocation). 'ERS' stays a valid type for the shared table only.
// Every phone path that starts an ENS campaign checks the PIN here, so wrong PINs are counted
// ACROSS calls (a redial no longer resets the count), locked out, and audited — in one implementation.
//
// Rules (owner-approved values, PIN_POLICY):
//   - Only an explicit wrong PIN counts. A missing PIN (nothing entered yet) never counts, and a backend error
//     throws (the caller hangs up, fail closed) without counting.
//   - 5 wrong PINs from one caller on one service within 15 min → that caller is locked out of that service for
//     15 min; while locked even the correct PIN is refused. Callers without a number share one 'anonymous' bucket.
//   - The SERVICE is never locked. Above 20 wrong PINs in an hour on one service the service is "under attack":
//     verifications are taken one at a time with a 10 s pause before each answer, and one audit alert is written
//     per hour. Trusted callers skip that queue (review round 3 — an attacker filling the queue must not keep
//     known staff out of an emergency service); their PIN is still compared and their own lockout still applies:
//       · a caller on the service's allowed list (callerListed; no caller list is passed today),
//       · a caller whose PIN was accepted in the last 2 minutes (verify, then start),
//       · a KNOWN caller: their number passed this service's PIN in the last 90 days and has no wrong PIN on it in
//         the current 15-minute window. One wrong PIN moves that number back to the queue (re-checked under the
//         caller lock), so a spoofed known number gets at most one guess outside the queue per window, also when
//         it sends requests in parallel.
//   - A correct PIN clears that caller's earlier wrong attempts. A Super Admin can clear a service's lockouts.
//   - The PIN and the entered digits are never logged, audited or stored.
//
// Under attack the wait happens in this process (no database connection is held while waiting) and at most
// PIN_POLICY.maxQueued verifications wait per service; more are answered 'busy' at once (the caller is asked to
// call again, nothing is counted). With several backend processes each process serialises on its own.

import { query, withTransaction } from '../db/pool.js';
import { keysMatch } from '../middleware/internalAuth.js';
import { dialKey } from './contactIdentity.js';
import { writeAudit } from './fsServerService.js';
import { logger, metrics } from '../infrastructure/index.js';

export const PIN_POLICY = Object.freeze({
  maxFailures:     5,       // wrong PINs per caller and service …
  windowMinutes:   15,      // … within this window → lockout
  lockMinutes:     15,      // lockout length
  attackPerHour:   20,      // wrong PINs per service and hour above which verifications slow down
  attackPauseMs:   10_000,  // pause before each answer while under attack
  maxQueued:       3,       // verifications allowed to wait per service while under attack
  knownCallerDays: 90,      // a number that passed the PIN this recently is a known caller (skips the attack queue)
});

const SERVICE_TYPES = new Set(['ENS', 'ERS']);
const ENTITY = { ENS: 'ens_configuration', ERS: 'ers_configuration' };

/** Caller bucket: the normalised number, or 'anonymous' when the call carried none. */
export function callerKey(callerNumber) {
  const k = dialKey(callerNumber == null ? null : String(callerNumber));
  return k ? k.slice(0, 40) : 'anonymous';
}

// Tests may shorten the pause; nothing else changes it.
let pauseMs = PIN_POLICY.attackPauseMs;
export function __setAttackPauseForTests(ms) { pauseMs = ms; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Per-service FIFO used only while a service is under attack. One waiting place per caller number, so one
// number cannot take every place (review round 1).
const queues = new Map();   // `${type}:${id}` → { tail: Promise, waiting: number, callers: Set }
async function oneAtATime(key, caller, fn) {
  let q = queues.get(key);
  if (!q) { q = { tail: Promise.resolve(), waiting: 0, callers: new Set() }; queues.set(key, q); }
  if (q.waiting >= PIN_POLICY.maxQueued || q.callers.has(caller)) return { result: 'busy' };
  q.waiting += 1;
  q.callers.add(caller);
  const run = q.tail.then(async () => {
    await sleep(pauseMs);
    return fn();
  });
  q.tail = run.catch(() => {}).finally(() => {
    q.waiting -= 1;
    q.callers.delete(caller);
    if (q.waiting === 0 && queues.get(key) === q) queues.delete(key);
  });
  return run;
}

// A caller whose PIN was just accepted is not queued again for the start that follows (verify-pin, then
// incidents / campaign start): the PIN is still compared, only the attack pause is skipped (review round 1).
const RECENT_PASS_MS = 120_000;
const recentPass = new Map();   // `${type}:${id}:${callerKey}` → expiry (ms)
function passedRecently(k) {
  const until = recentPass.get(k);
  if (until && until > Date.now()) return true;
  if (until) recentPass.delete(k);
  return false;
}
function rememberPass(k) {
  if (recentPass.size > 10_000) recentPass.clear();   // bounded memory
  recentPass.set(k, Date.now() + RECENT_PASS_MS);
}

const LOCK_SQL = `SELECT locked_until FROM pin_attempts
        WHERE service_type = $1 AND configuration_id = $2 AND caller_key = $3 AND outcome = 'LOCKOUT'
          AND cleared_at IS NULL AND locked_until > now()
        ORDER BY locked_until DESC LIMIT 1`;

// Known caller: passed this service's PIN within knownCallerDays and no uncleared wrong PIN in the current window.
// Never true for callers without a number (they share one bucket and cannot be told apart).
async function isKnownCaller(type, id, key) {
  if (key === 'anonymous') return false;
  const { rows: [r] } = await query(
    `SELECT EXISTS (SELECT 1 FROM pin_attempts
                     WHERE service_type = $1 AND configuration_id = $2 AND caller_key = $3 AND outcome = 'PASSED'
                       AND created_at > now() - make_interval(days => $4))
        AND NOT EXISTS (SELECT 1 FROM pin_attempts
                     WHERE service_type = $1 AND configuration_id = $2 AND caller_key = $3 AND outcome = 'FAILED'
                       AND cleared_at IS NULL AND created_at > now() - make_interval(mins => $5)) AS known`,
    [type, id, key, PIN_POLICY.knownCallerDays, PIN_POLICY.windowMinutes]
  );
  return r.known === true;
}

async function serviceFailuresLastHour(tq, type, id) {
  const { rows: [r] } = await tq(
    `SELECT COUNT(*)::int AS n FROM pin_attempts
      WHERE service_type = $1 AND configuration_id = $2 AND outcome = 'FAILED'
        AND cleared_at IS NULL AND created_at > now() - interval '1 hour'`,
    [type, id]
  );
  return r.n;
}

async function audit(tq, action, type, id, tenantId, details) {
  await writeAudit(tq, null, action, ENTITY[type], id, details, tenantId);
}

/**
 * Check a PIN for one service.
 * @param {object} p
 *   serviceType      'ENS' | 'ERS'
 *   configurationId  the service (configuration row) the PIN protects
 *   tenantId         that configuration's tenant (from the database, never from the request)
 *   storedPin        the configured PIN (null/empty = the service has no PIN)
 *   pin              what the caller entered
 *   callerNumber     the calling number (may be empty)
 *   callerListed     true when the caller is on the service's allowed list (skips the attack pause)
 *   path             short label of the entry path, for the audit row (e.g. 'ens_verify_pin')
 * @returns {Promise<{result: 'not_required'|'missing'|'ok'|'wrong'|'locked'|'busy', locked?: boolean}>}
 *   wrong + locked:true — this wrong PIN started a lockout.
 */
export async function checkPin({ serviceType, configurationId, tenantId = null, storedPin, pin, callerNumber,
  callerListed = false, path = null }) {
  if (!SERVICE_TYPES.has(serviceType)) throw new Error(`pinGuard: unknown service type ${serviceType}`);
  if (storedPin == null || String(storedPin) === '') return { result: 'not_required' };
  const entered = pin == null ? '' : String(pin).trim();
  if (entered === '') return { result: 'missing' };

  const id = Number(configurationId);
  const key = callerKey(callerNumber);
  const caller = callerNumber ? String(callerNumber).slice(0, 32) : null;
  const detail = (extra) => ({ service_type: serviceType, caller_number: caller, path, ...extra });

  // fastLane: a known caller admitted outside the attack queue. Re-checked under the caller lock, so parallel
  // requests from one (possibly spoofed) known number get exactly one guess outside the queue per window.
  const evaluateTx = (fastLane = false) => withTransaction(async (tq) => {
    // One evaluation at a time per caller and service, so parallel calls cannot slip past the count.
    await tq(`SET LOCAL lock_timeout = '5s'`);
    await tq(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`enrs:pin:${serviceType}:${id}:${key}`]);

    const { rows: [lock] } = await tq(LOCK_SQL, [serviceType, id, key]);
    if (lock) {
      await audit(tq, 'PIN_LOCKED_REFUSED', serviceType, id, tenantId, detail({ locked_until: lock.locked_until }));
      return { result: 'locked' };
    }

    if (fastLane) {
      const { rows: [f] } = await tq(
        `SELECT 1 FROM pin_attempts
          WHERE service_type = $1 AND configuration_id = $2 AND caller_key = $3 AND outcome = 'FAILED'
            AND cleared_at IS NULL AND created_at > now() - make_interval(mins => $4) LIMIT 1`,
        [serviceType, id, key, PIN_POLICY.windowMinutes]
      );
      if (f) return { result: 'requeue' };   // a wrong PIN arrived first: no longer known → the queue
    }

    if (keysMatch(entered, String(storedPin))) {
      // Rows are locked in id order here and in clearLockouts, so the two never deadlock (review round 2).
      await tq(
        `UPDATE pin_attempts SET cleared_at = now()
          WHERE id IN (SELECT id FROM pin_attempts
                        WHERE service_type = $1 AND configuration_id = $2 AND caller_key = $3 AND cleared_at IS NULL
                          AND outcome <> 'PASSED'
                        ORDER BY id FOR UPDATE)`,
        [serviceType, id, key]
      );
      // Known-caller record: at most one row a day per caller (never for callers without a number).
      if (key !== 'anonymous') {
        await tq(
          `INSERT INTO pin_attempts (service_type, configuration_id, tenant_id, caller_key, outcome)
           SELECT $1::varchar, $2::int, $3::int, $4::varchar, 'PASSED'
            WHERE NOT EXISTS (SELECT 1 FROM pin_attempts
                               WHERE service_type = $1 AND configuration_id = $2 AND caller_key = $4
                                 AND outcome = 'PASSED' AND created_at > now() - interval '1 day')`,
          [serviceType, id, tenantId, key]
        );
      }
      return { result: 'ok' };
    }

    await tq(
      `INSERT INTO pin_attempts (service_type, configuration_id, tenant_id, caller_key, outcome)
       VALUES ($1, $2, $3, $4, 'FAILED')`,
      [serviceType, id, tenantId, key]
    );
    const { rows: [c] } = await tq(
      `SELECT COUNT(*)::int AS n FROM pin_attempts
        WHERE service_type = $1 AND configuration_id = $2 AND caller_key = $3 AND outcome = 'FAILED'
          AND cleared_at IS NULL AND created_at > now() - make_interval(mins => $4)`,
      [serviceType, id, key, PIN_POLICY.windowMinutes]
    );
    await audit(tq, 'PIN_FAILED', serviceType, id, tenantId, detail({ recent_failures: c.n }));
    metrics.increment('enrs_pin_failed_total', { service_type: serviceType });

    let locked = false;
    if (c.n >= PIN_POLICY.maxFailures) {
      const { rows: [l] } = await tq(
        `INSERT INTO pin_attempts (service_type, configuration_id, tenant_id, caller_key, outcome, locked_until)
         VALUES ($1, $2, $3, $4, 'LOCKOUT', now() + make_interval(mins => $5))
         RETURNING locked_until`,
        [serviceType, id, tenantId, key, PIN_POLICY.lockMinutes]
      );
      await audit(tq, 'PIN_LOCKOUT', serviceType, id, tenantId, detail({ locked_until: l.locked_until }));
      logger.warn({ module: 'pin-guard', service_type: serviceType, configuration_id: id }, 'PIN lockout started for one caller');
      locked = true;
    }

    const perHour = await serviceFailuresLastHour(tq, serviceType, id);
    if (perHour > PIN_POLICY.attackPerHour) {
      const { rows: [already] } = await tq(
        `SELECT 1 FROM audit_logs
          WHERE action = 'PIN_ATTACK_ALERT' AND entity_type = $1 AND entity_id = $2
            AND created_at > now() - interval '1 hour' LIMIT 1`,
        [ENTITY[serviceType], String(id)]
      );
      if (!already) {
        await audit(tq, 'PIN_ATTACK_ALERT', serviceType, id, tenantId,
          { service_type: serviceType, failures_last_hour: perHour });
        logger.warn({ module: 'pin-guard', service_type: serviceType, configuration_id: id, failures_last_hour: perHour },
          'Many wrong PINs on one service: verifications slowed down');
      }
    }
    return { result: 'wrong', locked };
  });
  // A caller-lock wait over 5 s (a flood of parallel calls from one number) answers 'busy', never counts.
  const evaluate = (fastLane = false) => evaluateTx(fastLane).catch((err) => {
    if (err && err.code === '55P03') return { result: 'busy' };
    throw err;
  });

  const passKey = `${serviceType}:${id}:${key}`;
  // A wrong PIN ends the 2-minute "just verified" skip, so it cannot carry further guesses past the queue (QA round 3).
  const evaluated = (p) => p.then((r) => {
    if (r.result === 'ok') rememberPass(passKey);
    else if (r.result === 'wrong') recentPass.delete(passKey);
    return r;
  });

  // Attack check outside the evaluation, so no connection is held while waiting.
  if (!callerListed && !passedRecently(passKey)) {
    const perHour = await serviceFailuresLastHour(query, serviceType, id);
    if (perHour > PIN_POLICY.attackPerHour) {
      // A locked-out caller is answered at once and never takes a waiting place (review round 1).
      const { rows: [lock] } = await query(LOCK_SQL, [serviceType, id, key]);
      if (lock) {
        await audit(query, 'PIN_LOCKED_REFUSED', serviceType, id, tenantId, detail({ locked_until: lock.locked_until }));
        return { result: 'locked' };
      }
      // A known caller is checked at once, outside the queue the attack may have filled (review round 3).
      const queued = () => evaluated(oneAtATime(`${serviceType}:${id}`, key, () => evaluate(false)));
      if (!(await isKnownCaller(serviceType, id, key))) return queued();
      const fast = await evaluated(evaluate(true));
      return fast.result === 'requeue' ? queued() : fast;
    }
  }
  return evaluated(evaluate());
}

/** HTTP body for a refused check (Lua reads `reason`). */
export function refusal(result) {
  if (result.result === 'missing') return { status: 401, body: { success: false, authorized: false, pin_required: true, reason: 'pin_required', error: 'PIN required' } };
  if (result.result === 'locked' || result.locked) return { status: 423, body: { success: false, authorized: false, pin_required: true, reason: 'locked', error: 'Access temporarily locked' } };
  if (result.result === 'busy') return { status: 503, body: { success: false, authorized: false, pin_required: true, reason: 'busy', error: 'Try again shortly' } };
  return { status: 401, body: { success: false, authorized: false, pin_required: true, reason: 'invalid_pin', error: 'Invalid PIN' } };
}

/** True when the check lets the call go on. */
export const pinPassed = (r) => r.result === 'ok' || r.result === 'not_required';

/**
 * Super Admin: clear every lockout and wrong-PIN count of one service (audited).
 * @returns {Promise<number>} rows cleared
 */
export async function clearLockouts({ serviceType, configurationId, tenantId = null, userId }) {
  if (!SERVICE_TYPES.has(serviceType)) throw new Error(`pinGuard: unknown service type ${serviceType}`);
  return withTransaction(async (tq) => {
    const { rowCount } = await tq(
      `UPDATE pin_attempts SET cleared_at = now()
        WHERE id IN (SELECT id FROM pin_attempts
                      WHERE service_type = $1 AND configuration_id = $2 AND cleared_at IS NULL
                        AND outcome <> 'PASSED'
                      ORDER BY id FOR UPDATE)`,
      [serviceType, Number(configurationId)]
    );
    await writeAudit(tq, userId, 'PIN_LOCKOUTS_CLEARED', ENTITY[serviceType], configurationId,
      { service_type: serviceType, cleared: rowCount }, tenantId);
    return rowCount;
  });
}

/** A configuration row as the API returns it: never the PIN, only whether one is set (W0 PR-A, P-7). */
export function withoutPin(row) {
  if (!row) return row;
  const { pin, ...rest } = row;
  return { ...rest, pin_set: pin != null && String(pin) !== '' };
}
