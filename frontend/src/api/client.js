import {
  isUserActive, noteSessionExpiry, setServiceUnavailable, endSession, clearSessionState,
  isTemporaryRefusal, isSigningOut, beginSignOut, cancelSignOut,
} from './session.js';

export const BASE = import.meta.env.VITE_API_URL || '/api/v1';

// Query string from a filter object. Unset filters (undefined / null) are left out: URLSearchParams turns
// undefined into the text "undefined", and the ENS Campaigns "All" tab sent
// ?status=undefined, which matched no campaign, so the list was always empty.
export function qs(q) {
  if (q instanceof URLSearchParams) return q;
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(q || {})) {
    if (v === undefined || v === null) continue;   // '' is still sent, as before
    out.append(k, String(v));
  }
  return out;
}

// The browser's IANA time zone (e.g. "Asia/Riyadh"); undefined leaves the export in UTC.
export function viewerTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined; } catch { return undefined; }
}

function getToken() {
  return localStorage.getItem('enrs_token');
}

/** True when the access token has expired or can't be read. JWT payloads are base64url. */
export function isTokenExpired(token, now = Date.now()) {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(part.padEnd(part.length + ((4 - (part.length % 4)) % 4), '=')));
    return !(payload.exp * 1000 > now);
  } catch {
    return true;
  }
}

let refreshing = null;
const REFRESH_LOCK = 'enrs-auth-refresh';

async function runRefresh(tokenBefore) {
  // Another tab may have renewed while this one waited for the lock: the refresh cookie
  // has rotated, so use that tab's token instead of rotating again.
  const current = getToken();
  if (current && current !== tokenBefore && !isTokenExpired(current)) return { token: current };
  let res;
  try {
    res = await fetch(`${BASE}/auth/refresh`, { method: 'POST', credentials: 'include' });
  } catch {
    return { status: 0 };
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    return { status: res.status, code: body?.code, reason: body?.reason };
  }
  noteSessionExpiry(res.headers?.get?.('X-Session-Expires-At'));
  const { token } = await res.json().catch(() => ({}));
  if (!token) return { status: 0 };
  if (getToken()) localStorage.setItem('enrs_token', token);
  return { token };
}

/**
 * Renews the 15-minute access token from the httpOnly refresh cookie. The page's API calls,
 * the page-load restore and the live socket all use this one function (the server rotates the
 * refresh cookie on every renewal, so two renewals racing would look like a stolen token).
 * One renewal at a time in this tab (callers share it) and, where the browser has Web Locks,
 * across tabs too. Stores the new token unless the user signed out meanwhile.
 * Resolves { token } on success, else { status, code?, reason? } (status 0 = network error).
 */
export function refreshAccessToken() {
  if (!refreshing) {
    const tokenBefore = getToken();
    const run = () => runRefresh(tokenBefore);
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    refreshing = Promise.resolve()
      .then(() => (locks?.request ? locks.request(REFRESH_LOCK, run) : run()))
      .catch(() => ({ status: 0 }))
      .finally(() => { refreshing = null; });
  }
  return refreshing;
}

// No network, 429 or a server fault (5xx): keep the token and try again a little later.
const isTemporary = isTemporaryRefusal;
let retryDelays = [1000, 2000, 4000];
export function _setRefreshRetryDelaysForTests(d) { retryDelays = d; }
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Renewal that rides out a short server outage: back-off retries, "temporarily unavailable" notice. */
export async function refreshWithBackoff() {
  for (let attempt = 0; ; attempt++) {
    const r = await refreshAccessToken();
    if (r.token) { setServiceUnavailable(false); return r; }
    if (!isTemporary(r)) return r;
    setServiceUnavailable(true);
    if (attempt >= retryDelays.length) return r;
    await sleep(retryDelays[attempt]);
  }
}

/**
 * Signs out this device. The server ends the session named by the refresh cookie, so this
 * works with an expired access token (which is then not sent). Never throws.
 * The live socket is stopped first, and 401s / client:revoked meanwhile are ignored (they are
 * this sign-out, not a revoke). Local state is cleared only when the server signed out (2xx) or the
 * session was already gone (401). Anything else (no network, 429, 5xx…) leaves the server session and
 * cookie live, so local state is kept, the "temporarily unavailable" notice shows, the socket
 * reconnects, and this resolves { ok: false, unavailable: true }.
 */
export async function logoutSession() {
  beginSignOut();
  if (refreshing) await refreshing;            // let a running rotation finish first
  const token = getToken();
  let res = null;
  try {
    res = await fetch(`${BASE}/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      headers: token && !isTokenExpired(token) ? { Authorization: `Bearer ${token}` } : {},
    });
  } catch {}
  if (!res || !(res.ok || res.status === 401)) {
    cancelSignOut();
    setServiceUnavailable(true);
    return { ok: false, unavailable: true };
  }
  clearSessionState();
  return { ok: true };
}

const isAuthPath = path => path === '/auth/login' || path === '/auth/refresh';

function isSuperAdmin() {
  try { return JSON.parse(localStorage.getItem('enrs_user') || 'null')?.role === 'SUPER_ADMIN'; } catch { return false; }
}

function getActiveTenantId() {
  try {
    const user = JSON.parse(localStorage.getItem('enrs_user') || 'null');
    if (user?.role !== 'SUPER_ADMIN') return null;
    const stored = JSON.parse(localStorage.getItem('enrs_active_tenant') || 'null');
    return stored?.id ?? null;
  } catch {
    return null;
  }
}

async function request(method, path, body, opts = {}) {
  // Renew an expired token before sending, instead of collecting a 401 first.
  // A refused renewal is handled by the 401 branch below.
  if (!isAuthPath(path) && !opts.headers?.Authorization) {
    const current = getToken();
    if (current && isTokenExpired(current)) await refreshAccessToken();
  }
  const token = getToken();
  const activeTenantId = getActiveTenantId();

  // Inject tenant_id for SUPER_ADMIN operating in a specific tenant context.
  // GET: append ?tenant_id=N to the URL. POST/PUT/PATCH: add to body if not already set.
  let resolvedPath = path;
  let resolvedBody = body;
  if (activeTenantId) {
    if (method === 'GET' || method === 'DELETE') {
      const sep = path.includes('?') ? '&' : '?';
      resolvedPath = `${path}${sep}tenant_id=${activeTenantId}`;
    } else if (method !== 'GET' && !(body instanceof FormData)) {
      resolvedBody = body ? { ...body } : {};
      if (!resolvedBody.tenant_id) resolvedBody.tenant_id = activeTenantId;
    }
  }
  const res = await fetch(`${BASE}${resolvedPath}`, {
    method,
    credentials: 'include',
    headers: {
      ...(resolvedBody instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      // Only real interaction in the last minute keeps the session from idling out (polling does not).
      ...(isUserActive() ? { 'X-User-Active': '1' } : {}),
      ...opts.headers,
    },
    body: resolvedBody instanceof FormData ? resolvedBody : resolvedBody ? JSON.stringify(resolvedBody) : undefined,
  });
  noteSessionExpiry(res.headers?.get?.('X-Session-Expires-At'));

  if (res.status === 401 && !isAuthPath(path)) {
    // Our own sign-out is running: this 401 is expected; no refresh, no "session ended" page.
    if (isSigningOut()) throw Object.assign(new Error('Signed out'), { status: 401 });
    const refused = await res.json().catch(() => ({}));
    if (!opts.retried) {
      // One renewal attempt; a short outage is ridden out with back-off and never signs out.
      const renewed = await refreshWithBackoff();
      if (renewed.token) {
        return request(method, path, body, {
          ...opts, retried: true, headers: { ...opts.headers, Authorization: `Bearer ${renewed.token}` },
        });
      }
      if (isTemporary(renewed)) {
        throw Object.assign(new Error('Service temporarily unavailable. Try again shortly.'),
          { status: renewed.status, code: 'auth_unavailable' });
      }
      endSession(renewed.reason || refused.reason || 'expired');
    } else {
      endSession(refused.reason || 'no_session');
    }
    throw new Error('Session expired');
  }

  if (opts.blob && res.ok) { setServiceUnavailable(false); return res.blob(); }
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (res.status === 503 && data?.code === 'auth_unavailable') {
    // The server could not check the session (database outage): stay signed in, say so, retry later.
    setServiceUnavailable(true);
    throw Object.assign(new Error('Service temporarily unavailable. Try again shortly.'),
      { data, status: 503, code: 'auth_unavailable' });
  }
  if (res.ok) setServiceUnavailable(false);
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { data, status: res.status });
  return data;
}

export const api = {
  // Auth
  login:          (email, password) => request('POST', '/auth/login', { email, password }),
  logout:         ()                => logoutSession(),
  me:             ()                => request('GET',  '/auth/me'),
  changePassword: (cur, next)       => request('POST', '/auth/change-password', { currentPassword: cur, newPassword: next }),
  // The signed-in user's own sessions (0d): list, and end one of their other devices.
  mySessions:     ()                => request('GET',  '/auth/sessions'),
  endMySession:   (sid)             => request('POST', `/auth/sessions/${encodeURIComponent(sid)}/end`),
  endOtherSessions: ()              => request('POST', '/auth/sessions/end-others'),

  // Security → Active sessions (SUPER_ADMIN, tenant ADMIN for their own tenant). The tenant filter of a
  // Super Admin is the header's tenant selector (tenant_id is added by request()), as on every other page.
  security: {
    sessions:        (q)   => request('GET',  `/security/sessions?${qs(q || {})}`),
    endSession:      (sid) => request('POST', `/security/sessions/${encodeURIComponent(sid)}/end`),
    endUserSessions: (id)  => request('POST', `/security/users/${encodeURIComponent(id)}/end-sessions`),
  },

  // PBX REL-1 — Telephony & routing → Numbers (read-only; SUPER_ADMIN, ADMIN). tenant_id is added by request().
  pbx: {
    numbers: ()       => request('GET',  '/pbx/numbers'),
    explain: (number) => request('POST', '/pbx/numbers/explain', { number }),
    // REL-1 slice 2 — phone system status (read-only; SUPER_ADMIN, ADMIN).
    status:  ()       => request('GET',  '/pbx/status'),
  },

  // Dashboard
  dashMetrics: () => request('GET', '/dashboard/metrics'),
  dashActive:  () => request('GET', '/dashboard/active'),
  dashChart:   (p) => request('GET', `/dashboard/chart?period=${p || 'week'}`),

  // Tenants (SUPER_ADMIN only)
  // OPS-10 — read-only system health (computed by fs-cc; super admins).
  systemHealth: (fresh = false) => request('GET', `/system-health${fresh ? '?fresh=1' : ''}`),

  audit: {
    list: (q) => request('GET', `/audit?${qs(q || {})}`),
  },

  tenants: {
    list:   (q)      => request('GET',   `/tenants?${qs({ limit: 1000, ...(q || {}) })}`),
    get:    (id)     => request('GET',   `/tenants/${id}`),
    create: (d)      => request('POST',  '/tenants', d),
    update: (id, d)  => request('PATCH', `/tenants/${id}`, d),
  },

  // Users
  users: {
    list:   (q)      => request('GET',    `/users?${qs({ ...(q || {}) })}`),
    get:    (id)     => request('GET',    `/users/${id}`),
    create: (d)      => request('POST',   '/users', d),
    update: (id, d)  => request('PUT',    `/users/${id}`, d),
    remove: (id)     => request('DELETE', `/users/${id}`),
  },

  // Organizations
  orgs: {
    list:   (q)      => request('GET',    `/organizations?${qs({ limit: 1000, ...(q || {}) })}`),
    get:    (id)     => request('GET',    `/organizations/${id}`),
    create: (d)      => request('POST',   '/organizations', d),
    update: (id, d)  => request('PUT',    `/organizations/${id}`, d),
    remove: (id)     => request('DELETE', `/organizations/${id}`),
  },

  // Locations
  locations: {
    list:   (orgId)  => request('GET',    `/organizations/locations?organization_id=${orgId || ''}`),
    create: (d)      => request('POST',   '/organizations/locations', d),
    update: (id, d)  => request('PUT',    `/organizations/locations/${id}`, d),
    remove: (id)     => request('DELETE', `/organizations/locations/${id}`),
  },

  // Departments
  departments: {
    list:   (orgId)  => request('GET',    `/organizations/departments?organization_id=${orgId || ''}`),
    create: (d)      => request('POST',   '/organizations/departments', d),
    update: (id, d)  => request('PUT',    `/organizations/departments/${id}`, d),
    remove: (id)     => request('DELETE', `/organizations/departments/${id}`),
  },

  // Contacts
  contacts: {
    list:       (q)      => request('GET',    `/contacts?${qs({ limit: 1000, ...(q || {}) })}`),
    get:        (id)     => request('GET',    `/contacts/${id}`),
    create:     (d)      => request('POST',   '/contacts', d),   // may update the organization's existing contact (upserted: true)
    // What saving these identifiers would do: { status: new | update | other_organization | conflict, ... }
    identityCheck: (q)   => request('GET',    `/contacts/identity-check?${qs(q || {})}`),
    update:     (id, d)  => request('PUT',    `/contacts/${id}`, d),
    remove:     (id)     => request('DELETE', `/contacts/${id}`),
    // Emergency Contacts page: one server-side page (no forced limit, unlike list()).
    page:       (q)      => request('GET',    `/contacts?${qs(q || {})}`),
    roles:      ()       => request('GET',    '/contacts/roles'),
    exportCsv:  (q)      => request('GET',    `/contacts/export?${qs(q || {})}`, undefined, { blob: true }),
    bulkDelete: (ids)    => request('POST',   '/contacts/bulk-delete', { ids }),
    importTemplate: (format) => request('GET', `/contacts/import-template?${qs({ format })}`, undefined, { blob: true }),
    // opts.mode: 'preview' (check only) | 'commit'; opts.tenantId: explicit target tenant
    // (SUPER_ADMIN under All Tenants). orgId: only for files without an organization column.
    bulkUpload: (orgId, file, opts = {}) => {
      const fd = new FormData();
      fd.append('file', file);
      if (orgId) fd.append('organization_id', orgId);
      if (opts.mode) fd.append('mode', opts.mode);
      // request() does not add the selected tenant to multipart bodies; the server must
      // still see it so a SUPER_ADMIN imports only into the selected or chosen tenant.
      const tenantId = getActiveTenantId() || (opts.tenantId && isSuperAdmin() ? Number(opts.tenantId) : null);
      if (tenantId) fd.append('tenant_id', tenantId);
      return request('POST', '/contacts/bulk-upload', fd);
    },
  },

  // Responder Groups
  groups: {
    list:         (q)         => request('GET',    `/groups?${qs({ limit: 1000, ...(q || {}) })}`),
    get:          (id)        => request('GET',    `/groups/${id}`),
    create:       (d)         => request('POST',   '/groups', d),
    update:       (id, d)     => request('PUT',    `/groups/${id}`, d),
    remove:       (id)        => request('DELETE', `/groups/${id}`),
    addMembers:   (id, ids)   => request('POST',   `/groups/${id}/members`, { contact_ids: ids }),
    removeMember: (id, cid)   => request('DELETE', `/groups/${id}/members/${cid}`),
  },

  // ENS
  ens: {
    list:       (q)      => request('GET',    `/ens/configurations?${qs(q || {})}`),
    get:        (id)     => request('GET',    `/ens/configurations/${id}`),
    create:     (d)      => request('POST',   '/ens/configurations', d),
    update:     (id, d)  => request('PUT',    `/ens/configurations/${id}`, d),
    toggle:     (id)     => request('PATCH',  `/ens/configurations/${id}/toggle`),
    remove:     (id)     => request('DELETE', `/ens/configurations/${id}`),
    clearPinLockouts: (id) => request('POST', `/ens/configurations/${id}/pin-lockouts/clear`),
    notifications: (q)   => request('GET',    `/ens/notifications?${qs(q || {})}`),
    trigger:    (d)      => request('POST',   '/ens/notifications', d),
  },

  // ERS
  ers: {
    list:       (q)      => request('GET',    `/ers/configurations?${qs(q || {})}`),
    get:        (id)     => request('GET',    `/ers/configurations/${id}`),
    create:     (d)      => request('POST',   '/ers/configurations', d),
    update:     (id, d)  => request('PUT',    `/ers/configurations/${id}`, d),
    toggle:     (id)     => request('PATCH',  `/ers/configurations/${id}/toggle`),
    remove:     (id)     => request('DELETE', `/ers/configurations/${id}`),
    tierGroups:       (id)   => request('GET', `/ers/configurations/${id}/tier-groups`),
    updateTierGroups: (id, d) => request('PUT', `/ers/configurations/${id}/tier-groups`, d),
    incidents:        (q)    => request('GET',  `/ers/incidents?${qs(q || {})}`),
    incident:         (uuid) => request('GET',  `/ers/incidents/${uuid}/detail`),
    queue:            ()     => request('GET',  '/ers/queue'),
    completeIncident: (uuid, body) => request('POST', `/ers/incidents/${uuid}/complete`, body || {}),
    cancelIncident:   (uuid) => request('POST', `/ers/incidents/${uuid}/cancel`),
    confMembers:      (room) => request('GET',  `/ers/conference/${room}/members`),
    confKick:         (room, memberId) => request('POST', `/ers/conference/${room}/kick`, { member_id: memberId }),
    confMute:         (room, memberId, muted) => request('POST', `/ers/conference/${room}/mute`, { member_id: memberId, muted }),
    confPlay:         (room, audioPath) => request('POST', `/ers/conference/${room}/play`, { audio_path: audioPath }),
  },

  // Service Registry (emergency numbers — full CRUD)
  services: {
    list:   (q)      => request('GET',    `/services?${qs(q || {})}`),
    get:    (id)     => request('GET',    `/services/${id}`),
    create: (d)      => request('POST',   '/services', d),
    update: (id, d)  => request('PUT',    `/services/${id}`, d),
    remove: (id)     => request('DELETE', `/services/${id}`),
  },

  // ENS Campaigns
  campaigns: {
    list:         (q)      => request('GET',  `/campaigns?${qs(q || {})}`),
    get:          (id)     => request('GET',  `/campaigns/${id}`),
    destinations: (id, q)  => request('GET',  `/campaigns/${id}/destinations?${qs(q || {})}`),
    trigger:      (d)      => request('POST', '/campaigns', d),
    pause:        (id)     => request('POST', `/campaigns/${id}/pause`),
    resume:       (id)     => request('POST', `/campaigns/${id}/resume`),
    cancel:       (id)     => request('POST', `/campaigns/${id}/cancel`),
    engineStats:  ()       => request('GET',  '/campaigns/engine/stats'),
  },

  // Reports
  reports: {
    // Legacy endpoints (kept for backward-compat with old pages)
    notifications: (q) => request('GET', `/reports/notifications?${qs(q || {})}`),
    contactUsage:  ()  => request('GET', '/reports/contact-usage'),
    ensBroadcasts: (q) => request('GET', `/reports/ens-broadcasts?${qs(q || {})}`),
    // Unified paginated report endpoints
    ers:           (q) => request('GET', `/reports/ers?${qs(q || {})}`),
    ersDetail:     (uuid) => request('GET', `/reports/ers/${uuid}`),
    ens:              (q)    => request('GET', `/reports/ens?${qs(q || {})}`),
    ensDetail:        (uuid) => request('GET', `/reports/ens/${uuid}`),
    // Campaign engine report (ens_campaigns / ens_campaign_destinations)
    ensCampaigns:     (q)    => request('GET', `/reports/ens-campaigns?${qs(q || {})}`),
    ensCampaignDetail:(id)   => request('GET', `/reports/ens-campaigns/${id}`),
    // Excel exports (returned as a Blob; the session token is sent as for any API call)
    ensCampaignsExport: (q) => request('GET', `/reports/ens-campaigns/export?${qs(q || {})}`, undefined, { blob: true }),
    // Single-item reports are written in the viewer's time zone (named in the file).
    ensCampaignExport:  (id) => request('GET', `/reports/ens-campaigns/${id}/export?${qs({ tz: viewerTimeZone() })}`, undefined, { blob: true }),
    ersExport:          (q) => request('GET', `/reports/ers/export?${qs(q || {})}`, undefined, { blob: true }),
    ersIncidentExport:  (uuid) => request('GET', `/reports/ers/${uuid}/export?${qs({ tz: viewerTimeZone() })}`, undefined, { blob: true }),
  },

  // Settings
  settings: {
    list:             ()          => request('GET', '/settings'),
    update:           (key, val)  => request('PUT', `/settings/${key}`, { value: val }),
    eslStatus:        ()          => request('GET', '/settings/esl/status'),
    flags:            ()          => request('GET', '/settings/feature-flags'),
    setFlag:          (key, val)  => request('PATCH', `/settings/feature-flags/${key}`, { is_enabled: val }),
    emergencyNumbers: ()          => request('GET', '/settings/emergency-numbers'),
    testMode:         ()          => request('GET', '/settings/test-mode'),
  },

  // Phone registrations + SIP trunk status (read-only, admins)
  phoneRegistrations: {
    list: () => request('GET', '/phone-registrations'),
  },

  // Telephony gateways (Phase 4 — gateway-agnostic dialing)
  gateways: {
    list:   ()       => request('GET',    '/gateways'),
    create: (d)      => request('POST',   '/gateways', d),
    update: (id, d)  => request('PUT',    `/gateways/${id}`, d),
    remove: (id)     => request('DELETE', `/gateways/${id}`),
    deploy: (id)     => request('POST',   `/gateways/${id}/deploy`),
    // D-2: deleted gateways still on FreeSWITCH, and the retry of one removal (by row id).
    held:             ()   => request('GET',  '/gateways/held'),
    removeFromServer: (id) => request('POST', `/gateways/${id}/remove-from-server`),
  },

  // IVR flows
  ivr: {
    list:     (q)           => request('GET',    `/ivr/flows?${qs(q || {})}`),
    get:      (uuid)        => request('GET',    `/ivr/flows/${uuid}`),
    create:   (d)           => request('POST',   '/ivr/flows', d),
    update:   (uuid, d)     => request('PUT',    `/ivr/flows/${uuid}`, d),
    delete:   (uuid)        => request('DELETE', `/ivr/flows/${uuid}`),
    validate: (uuid, graph) => request('POST',   `/ivr/flows/${uuid}/validate`, graph ? { graph } : {}),
    // expectedDraftHash: the draft fingerprint this tab last loaded/saved; the server
    // refuses (409 DRAFT_CONFLICT) if the stored draft changed elsewhere (KF-31).
    publish:  (uuid, notes, expectedDraftHash) => request('POST', `/ivr/flows/${uuid}/publish`,
      { change_notes: notes || undefined, expected_draft_hash: expectedDraftHash || undefined }),
    versions: (uuid)        => request('GET',    `/ivr/flows/${uuid}/versions`),
    getVersion: (uuid, v)   => request('GET',    `/ivr/flows/${uuid}/versions/${v}`),
    bind:             (uuid, numId) => request('PATCH',  `/ivr/flows/${uuid}/bind`, { emergency_number_id: numId }),
    unbind:           (uuid, numId) => request('PATCH',  `/ivr/flows/${uuid}/unbind`, { emergency_number_id: numId }),
    listTemplates:    ()            => request('GET',    '/ivr/flows/templates'),
    createFromTemplate: (id, name) => request('POST',   `/ivr/flows/templates/${id}/create`, name ? { name } : {}),
    nodeTypes: () => request('GET', '/ivr/node-types'),
    // Business-hours schedules made in the Contact Center (read-only; 503 when it cannot be reached).
    schedules: () => request('GET', '/ivr/schedules'),
  },

  // Media
  media: {
    list:   (q)   => request('GET',    `/media?${qs(q || {})}`),
    upload: (orgId, type, file) => {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('organization_id', orgId);
      fd.append('type', type || 'RECORDING');
      return request('POST', '/media/upload', fd);
    },
    remove: (id)  => request('DELETE', `/media/${id}`),
  },

  // Media Library (enterprise replacement for Audio Library)
  mediaLibrary: {
    list: (q) => {
      const p = qs();
      Object.entries(q || {}).forEach(([k, v]) => {
        if (v != null && v !== '' && v !== 'undefined') p.set(k, v);
      });
      return request('GET', `/media-library?${p}`);
    },
    categories:  ()     => request('GET',    '/media-library/categories'),
    get:         (id)   => request('GET',    `/media-library/${id}`),
    upload:      (fd)   => request('POST',   '/media-library/upload', fd),
    scan:        ()     => request('POST',   '/media-library/scan'),
    update:      (id,d) => request('PUT',    `/media-library/${id}`, d),
    deploy:      (id)   => request('POST',   `/media-library/${id}/deploy`),
    remove:      (id)   => request('DELETE', `/media-library/${id}`),
    // <audio src> / <a download> cannot send an Authorization header, so the UI asks for a
    // short-lived signature scoped to one file + purpose (see api/mediaAccess.js) instead of
    // putting the session token in the URL.
    access:      (id, purpose = 'stream') => request('GET', `/media-library/${id}/access?purpose=${purpose}`),
    waveform:    (id)   => request('GET',    `/media-library/${id}/waveform`),
  },

  // Conference Recording Management
  recordings: {
    list: (q) => {
      const p = qs();
      Object.entries(q || {}).forEach(([k, v]) => {
        if (v != null && v !== '' && v !== 'undefined') p.set(k, v);
      });
      return request('GET', `/recordings?${p}`);
    },
    get:         (id)   => request('GET',    `/recordings/${id}`),
    update:      (id,d) => request('PUT',    `/recordings/${id}`, d),
    archive:     (id)   => request('POST',   `/recordings/${id}/archive`),
    remove:      (id)   => request('DELETE', `/recordings/${id}`),
    access:      (id, purpose = 'stream') => request('GET', `/recordings/${id}/access?purpose=${purpose}`),
    waveform:    (id)   => request('GET',    `/recordings/${id}/waveform`),
  },

  // Legacy deployment audio (kept for IVR Builder backward-compat)
  deployment: {
    listAudio:      (q)       => request('GET',    `/deployment/audio?${qs(q || {})}`),
    scanAudio:      ()        => request('POST',   '/deployment/audio/scan'),
    listCategories: ()        => request('GET',    '/deployment/audio/categories'),
    uploadAudio:    (formData) => request('POST',  '/deployment/audio/upload', formData),
    deployAudio:    (id)      => request('POST',   `/deployment/audio/${id}/deploy`),
    deleteAudio:    (id)      => request('DELETE', `/deployment/audio/${id}`),
    listFlows:      ()        => request('GET',    '/deployment/flows'),
    previewDeploy:  (uuid)    => request('GET',    `/deployment/flows/${uuid}/preview`),
    deploy:         (uuid)    => request('POST',   `/deployment/flows/${uuid}/deploy`),
    flowHistory:    (uuid, n) => request('GET',    `/deployment/flows/${uuid}/history${n ? `?limit=${n}` : ''}`),
    redeployAll:    ()        => request('POST',   '/deployment/redeploy-all'),
    diagnostics:    ()        => request('GET',    '/deployment/diagnostics'),
    reloadXml:      ()        => request('POST',   '/deployment/diagnostics/reloadxml'),
    paths:          ()        => request('GET',    '/deployment/diagnostics/paths'),
    eslStatus:      ()        => request('GET',    '/deployment/diagnostics/esl'),
    disableLegacyExtension: (file, extensionName) =>
      request('POST', '/deployment/diagnostics/disable-legacy-extension', { file, extension_name: extensionName }),
  },

  // Conference Operations Center
  monitoring: {
    conferences: ()       => request('GET', '/monitoring/conferences'),
    status:      ()       => request('GET', '/monitoring/status'),
    // Conference controls
    lock:        (room)   => request('POST',   `/monitoring/conferences/${room}/lock`),
    unlock:      (room)   => request('POST',   `/monitoring/conferences/${room}/unlock`),
    recordStart: (room, path) => request('POST', `/monitoring/conferences/${room}/record/start`, { path }),
    recordStop:  (room, path) => request('POST', `/monitoring/conferences/${room}/record/stop`,  { path }),
    playAudio:   (room, audio_path) => request('POST', `/monitoring/conferences/${room}/play`, { audio_path }),
    say:         (room, text) => request('POST', `/monitoring/conferences/${room}/say`, { text }),
    invite:      (room, dial_string) => request('POST', `/monitoring/conferences/${room}/invite`, { dial_string }),
    terminate:   (room)   => request('DELETE', `/monitoring/conferences/${room}`),
    // Member controls
    mute:     (room, id) => request('POST',   `/monitoring/conferences/${room}/members/${id}/mute`),
    unmute:   (room, id) => request('POST',   `/monitoring/conferences/${room}/members/${id}/unmute`),
    kick:     (room, id) => request('DELETE', `/monitoring/conferences/${room}/members/${id}`),
    deaf:     (room, id) => request('POST',   `/monitoring/conferences/${room}/members/${id}/deaf`),
    undeaf:   (room, id) => request('POST',   `/monitoring/conferences/${room}/members/${id}/undeaf`),
    volume:   (room, id, direction, level) => request('POST', `/monitoring/conferences/${room}/members/${id}/volume`, { direction, level }),
    energy:   (room, id, level) => request('POST', `/monitoring/conferences/${room}/members/${id}/energy`, { level }),
    floor:    (room, id) => request('POST',   `/monitoring/conferences/${room}/members/${id}/floor`),
    transfer: (room, id, extension) => request('POST', `/monitoring/conferences/${room}/members/${id}/transfer`, { extension }),
    promote:  (room, id) => request('POST',   `/monitoring/conferences/${room}/members/${id}/moderator`),
  },

  // ── Platform Configuration Framework (Phase 7) ───────────────────────────────
  platformConfig: {
    providers:     ()                       => request('GET',  '/platform/config/providers'),
    summary:       ()                       => request('GET',  '/platform/config/summary'),
    platformStatus: ()                      => request('GET',  '/platform/config/status'),
    inspectDialplan: ()                     => request('GET',  '/platform/config/dialplan/inspection'),
    read:          (id)                     => request('GET',  `/platform/config/${id}`),
    preview:       (id, changes, checksum)         => request('POST', `/platform/config/${id}/preview`, { changes, expectedChecksum: checksum ?? undefined }),
    deploy:        (id, changes, reason, checksum) => request('POST', `/platform/config/${id}/deploy`, { changes, reason, expectedChecksum: checksum ?? undefined }),
    rollback:      (id, versionId, reason)  => request('POST', `/platform/config/${id}/rollback/${versionId}`, { reason }),
    history:       (id, params)             => request('GET',  `/platform/config/${id}/history?${qs(params ?? {})}`),
    diff:          (id, v1, v2)             => request('GET',  `/platform/config/${id}/history/${v1}/diff/${v2}`),
    audit:         (id)                     => request('GET',  `/platform/config/${id}/audit`),
    auditGlobal:   (params)                 => request('GET',  `/platform/config/audit?${qs(params ?? {})}`),
  },
};
