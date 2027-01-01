import { timingSafeEqual, createHash } from 'crypto';
import rateLimit from 'express-rate-limit';

// Timing-safe key comparison — prevents brute-force timing attacks.
// Also used by rbac.js requireInternalKey (one comparison for both guards).
export function keysMatch(a, b) {
  try {
    // Pad both to same length via SHA-256 before comparison
    const ha = createHash('sha256').update(String(a)).digest();
    const hb = createHash('sha256').update(String(b)).digest();
    return timingSafeEqual(ha, hb);
  } catch {
    return false;
  }
}

// Emergency start paths (W0 PR-A, P-9): service lookups, PIN checks and the requests that start an ENS campaign
// or an ERS incident. They get their own bucket, so other internal traffic from the same FreeSWITCH host (all Lua
// calls share its IP) can never use up the budget an emergency call needs. Paths relative to /api/v1/internal.
const EMERGENCY_PATHS = [
  /^\/ens\/lookup$/, /^\/ens\/verify-pin$/, /^\/ens\/campaign\/start(-by-config)?$/,
  /^\/ers\/lookup$/, /^\/ers\/incidents$/, /^\/ers\/ring-all$/, /^\/ers\/overflow\/enqueue$/,
];
export const isEmergencyPath = (p) => EMERGENCY_PATHS.some((re) => re.test(String(p || '').split('?')[0]));

// Rate limiter specifically for internal routes (separate bucket from public API)
export const internalRateLimit = rateLimit({
  windowMs: 60_000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip,
  message: { error: 'Internal rate limit exceeded' },
  skip: (req) => process.env.NODE_ENV === 'test' || isEmergencyPath(req.path),
});

// Counted per service (review round 3): every Lua call comes from the same FreeSWITCH address, so one budget per
// address would let a flood of calls to ONE service (any tenant) use up the budget of every other emergency service.
// The key is the address + the service the request names (configuration id, else the ENS trigger number or the
// dialled number); FreeSWITCH
// sets these values, not the caller.
export function emergencyKey(req) {
  const b = req.body || {}, q = req.query || {};
  const svc = String(req.path || '').startsWith('/ens') ? 'ens' : 'ers';
  const target = b.configuration_id ?? q.configuration_id ?? b.trigger_number ?? q.number ?? b.ivr_number ?? q.ivr_number
    ?? b.number ?? '';
  return `${req.ip}|${svc}|${String(target).slice(0, 40)}`;
}

export const emergencyRateLimit = rateLimit({
  windowMs: 60_000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: emergencyKey,
  message: { error: 'Internal rate limit exceeded' },
  skip: (req) => process.env.NODE_ENV === 'test' || !isEmergencyPath(req.path),
});

// X-Internal-Key middleware — rejects any request without correct shared secret
export function internalAuth(req, res, next) {
  const key = req.headers['x-internal-key'];
  const expected = process.env.INTERNAL_API_KEY;

  if (!expected) {
    console.error('[internal] INTERNAL_API_KEY env var is not set — rejecting all internal requests');
    return res.status(503).json({ error: 'Internal API not configured' });
  }

  if (!key || !keysMatch(key, expected)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  next();
}
