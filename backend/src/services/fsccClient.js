/**
 * fs-cc internal API client (M4c — business hours shared with the contact center).
 *
 * fs-enrs reads the contact-center business-hours schedules from fs-cc's read-only
 * internal API (mounted at /internal/v1 on the fs-cc backend, header X-Internal-Key):
 *   GET /internal/v1/schedules                 → { schedules: [{ id, name, time_zone }] }
 *   GET /internal/v1/schedules/:id/status      → { id, state, next_change }
 *   PUT /internal/v1/schedule-usage/enrs       ← { items: [{ schedule_id, kind, ref_id, ref_name }] }
 *
 * Env (read on every call, so a restart is not needed in tests):
 *   FSCC_BASE_URL           e.g. http://cc-backend:4000   (unset → FsccUnavailableError)
 *   FSCC_INTERNAL_API_KEY   shared with fs-cc's FSCC_INTERNAL_API_KEY; separate from
 *                           fs-enrs' own INTERNAL_API_KEY. Never logged or returned.
 *
 * Every call has a 3 s timeout. Every failure (not configured, network, timeout,
 * non-2xx, bad JSON) throws FsccUnavailableError with a short reason; callers
 * decide whether to fail soft (usage sync, ENS dialing) or answer 503 (designer list).
 * Calls never happen during a phone call: the IVR step reads the hours file locally.
 */

export const FSCC_TIMEOUT_MS = 3000;

export class FsccUnavailableError extends Error {
  constructor(reason, status = null) {
    super(`fs-cc unavailable: ${reason}`);
    this.name = 'FsccUnavailableError';
    this.code = 'FSCC_UNAVAILABLE';
    this.reason = reason;
    this.status = status;
  }
}

export class FsccNotFoundError extends FsccUnavailableError {
  constructor() {
    super('not_found', 404);
    this.name = 'FsccNotFoundError';
  }
}

function settings() {
  const base = String(process.env.FSCC_BASE_URL || '').trim().replace(/\/+$/, '');
  const key  = String(process.env.FSCC_INTERNAL_API_KEY || '');
  return { base, key };
}

export function fsccConfigured() {
  const { base, key } = settings();
  return base !== '' && key !== '';
}

async function call(method, path, body, timeoutMs = FSCC_TIMEOUT_MS) {
  const { base, key } = settings();
  if (!base || !key) throw new FsccUnavailableError('not_configured');

  // One 3 s budget for the whole exchange (connect, headers and body).
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          'X-Internal-Key': key,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
    } catch {
      // A fixed, short reason only — never the underlying error text.
      throw new FsccUnavailableError(ctrl.signal.aborted ? 'timeout' : 'network');
    }

    if (res.status === 404) throw new FsccNotFoundError();
    if (!res.ok) throw new FsccUnavailableError(`http_${res.status}`, res.status);
    try {
      return await res.json();
    } catch {
      throw new FsccUnavailableError(ctrl.signal.aborted ? 'timeout' : 'bad_json', res.status);
    }
  } finally {
    clearTimeout(timer);
  }
}

/** All fs-cc schedules: [{ id, name, time_zone }]. */
export async function listSchedules() {
  const data = await call('GET', '/internal/v1/schedules');
  if (!data || !Array.isArray(data.schedules)) throw new FsccUnavailableError('bad_response');
  return data.schedules
    .filter(s => s && Number.isInteger(Number(s.id)) && Number(s.id) > 0)
    .map(s => ({ id: Number(s.id), name: String(s.name ?? ''), time_zone: s.time_zone ?? null }));
}

/**
 * Current state of one schedule: { id, state: 'open'|'closed'|'holiday', next_change: Date|null }.
 * Unknown schedule → FsccNotFoundError (a subclass of FsccUnavailableError).
 */
export async function scheduleStatus(id) {
  const sid = Number(id);
  if (!Number.isInteger(sid) || sid <= 0) throw new FsccUnavailableError('bad_schedule_id');
  const data = await call('GET', `/internal/v1/schedules/${sid}/status`);
  const state = data?.state;
  if (!['open', 'closed', 'holiday'].includes(state)) throw new FsccUnavailableError('bad_response');
  let nextChange = null;
  if (data.next_change) {
    const d = new Date(data.next_change);
    if (!Number.isNaN(d.getTime())) nextChange = d;
  }
  return { id: sid, state, next_change: nextChange };
}

/** Replace all fs-enrs usage rows in fs-cc: items [{ schedule_id, kind: 'ivr'|'ens', ref_id, ref_name }]. */
export async function putUsage(items) {
  return call('PUT', '/internal/v1/schedule-usage/enrs', { items: Array.isArray(items) ? items : [] });
}

/**
 * OPS-10 — the read-only system health fs-cc computes (server, FreeSWITCH, services,
 * setup checks), shown on the fs-enrs System health page. fs-cc runs its checks in
 * parallel under 3 s each, so this call gets a longer budget.
 */
export const SYSTEM_HEALTH_TIMEOUT_MS = 8000;
export async function systemHealth({ fresh = false } = {}) {
  const data = await call('GET', `/internal/v1/system-health${fresh ? '?fresh=1' : ''}`, undefined, SYSTEM_HEALTH_TIMEOUT_MS);
  if (!data || !Array.isArray(data.checks) || !data.summary) throw new FsccUnavailableError('bad_response');
  return data;
}
