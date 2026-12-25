/**
 * Who may read /metrics and /health/full — same model as FS-CC CN-4
 * (fs-cc backend/services/metricsService.js; ported, not shared).
 *
 *   METRICS_ENABLED  true → GET /metrics is served. Default off → 404, like any unknown path.
 *   METRICS_ALLOW    source addresses allowed (CIDR list, "none" = token only).
 *                    Unset → loopback only (127.0.0.0/8, ::1).
 *   METRICS_TOKEN    optional; "Authorization: Bearer <token>" is also allowed. Never logged.
 *
 * A request that came through a proxy (X-Forwarded-For / X-Real-IP / Forwarded) is never
 * let in by address — behind nginx every caller would look local — only by token.
 * /health/live and /health/ready are not affected (Docker healthcheck, FS-CC ENRS_HEALTH_URL).
 */

import net from 'node:net';
import { createHash, timingSafeEqual } from 'node:crypto';

export const DEFAULT_METRICS_ALLOW = '127.0.0.0/8,::1/128';

/** "10.0.0.0/8, ::1" → { list: BlockList, invalid: [...], empty }. "none" → empty list. */
export function parseAllowList(value) {
  const list = new net.BlockList();
  const invalid = [];
  const raw = (value == null ? DEFAULT_METRICS_ALLOW : String(value)).trim();
  if (raw.toLowerCase() === 'none') return { list, invalid, empty: true };
  let count = 0;
  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [addr, bits, extra] = entry.split('/');
    const type = net.isIP(addr);
    const max = type === 4 ? 32 : 128;
    const prefix = bits === undefined ? max : Number(bits);
    if (!type || extra !== undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > max || (bits !== undefined && !/^\d+$/.test(bits))) {
      invalid.push(entry);
      continue;
    }
    list.addSubnet(addr, prefix, type === 4 ? 'ipv4' : 'ipv6');
    count += 1;
  }
  return { list, invalid, empty: count === 0 };
}

/**
 * "::ffff:10.1.2.3" → "10.1.2.3" so IPv4 ranges match on dual-stack sockets. The caller is
 * then checked as IPv4. A METRICS_ALLOW entry in IPv4-mapped form ("::ffff:10.0.0.0/104")
 * still matches, because node:net BlockList treats it as that IPv4 range (checked on Node
 * 20 and 22), but write IPv4 CIDRs ("10.0.0.0/8"): that form is clearer and does not rely on it.
 */
function normalizeAddress(addr) {
  if (typeof addr !== 'string') return null;
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  return m ? m[1] : addr;
}

const digest = (s) => createHash('sha256').update(String(s)).digest();

/** METRICS_* from the environment (read once, when the router is built). */
export function metricsConfigFromEnv(env = process.env) {
  return {
    enabled: /^(true|1|yes|on)$/i.test((env.METRICS_ENABLED || '').trim()),
    allow: (env.METRICS_ALLOW || '').trim() || undefined,
    token: (env.METRICS_TOKEN || '').trim() || null,
  };
}

/** Returns (req) => boolean: may this request read /metrics or /health/full? */
export function createMetricsAccess({ allow, token } = {}) {
  const { list, empty } = parseAllowList(allow);
  const tokenDigest = token ? digest(token) : null;
  return (req) => {
    if (tokenDigest) {
      const m = /^Bearer\s+(.+)$/i.exec(req.headers?.authorization || '');
      if (m && timingSafeEqual(digest(m[1].trim()), tokenDigest)) return true;
    }
    if (empty) return false;
    const h = req.headers || {};
    // Present at all (even empty) = proxied. Stricter than FS-CC, which tests the value.
    if ('x-forwarded-for' in h || 'x-real-ip' in h || 'forwarded' in h) return false;
    const addr = normalizeAddress(req.socket?.remoteAddress);
    const type = addr && net.isIP(addr);
    if (!type) return false;
    try { return list.check(addr, type === 4 ? 'ipv4' : 'ipv6'); } catch { return false; }
  };
}
