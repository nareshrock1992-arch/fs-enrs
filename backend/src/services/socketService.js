import { Server } from 'socket.io';
import { config } from '../config/index.js';
import { setSocketIO, eslStatus } from './eslService.js';
import { hasTenantContext } from '../middleware/tenantScope.js';
import { verifyAccessToken } from '../middleware/auth.js';
import { checkAccess, onSessionsEnded } from './sessionService.js';

let _io = null;

// Send an event to the dashboard clients allowed to see it.
//   tenantId (or a promise of it): that tenant's sockets + SUPER_ADMINs.
//   no tenant: SUPER_ADMINs only. Every event here describes tenant data, so an event
//   whose tenant is unknown must not reach another tenant (fail closed).
// Rooms are joined only by authenticateSocket from a verified token; no client event
// joins a room, so a tenant cannot subscribe to another tenant by guessing its name.
export const AUTHENTICATED_ROOM = 'authenticated';
const SUPER_ADMIN_ROOM = 'role:SUPER_ADMIN';
export const sessionRoom = (sid) => `session:${sid}`;

// Sessions ended in the last access-token lifetime (sid → { reason, until }). Filled by the end listener below, read
// right before and right after a socket joins its rooms: closes the gap between a passing check and the join.
const recentlyEnded = new Map();
const MAX_REMEMBERED = 50_000;
export function accessTokenLifetimeMs(spec = config.jwt.accessExpiry) {
  const m = /^(\d+)\s*(ms|s|m|h|d)?$/.exec(String(spec).trim());
  if (!m) return 15 * 60_000;
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? 's'];
  return Number(m[1]) * unit;
}
export function rememberEndedSessions(rows, reason, now = Date.now()) {
  const until = now + accessTokenLifetimeMs();
  for (const [sid, e] of recentlyEnded) if (e.until <= now) recentlyEnded.delete(sid);
  if (recentlyEnded.size + rows.length > MAX_REMEMBERED) recentlyEnded.clear();   // bounded; the DB check remains
  for (const r of rows) if (r?.sid) recentlyEnded.set(r.sid, { reason, until });
}
export function recentlyEndedReason(sid, now = Date.now()) {
  const e = sid ? recentlyEnded.get(sid) : null;
  if (!e) return null;
  if (e.until <= now) { recentlyEnded.delete(sid); return null; }
  return e.reason;
}
onSessionsEnded(rememberEndedSessions);

function deliver(event, data, tenantId) {
  if (!_io) return;
  if (tenantId) {
    _io.to(`tenant:${tenantId}`).to(SUPER_ADMIN_ROOM).emit(event, data);
  } else {
    _io.to(SUPER_ADMIN_ROOM).emit(event, data);
  }
}

export function emitInternal(event, data, tenantId) {
  if (typeof tenantId?.then === 'function') {
    tenantId.then((id) => deliver(event, data, id), () => deliver(event, data, null));
    return;
  }
  deliver(event, data, tenantId);
}

// Forget everything a socket was given: rooms, identity, expiry timer. Also bumps the socket's generation, so a
// session check still in flight for an earlier authenticate can never grant rooms afterwards (§2a.4).
export function clearSocketAuth(socket) {
  socket.authGen = (socket.authGen ?? 0) + 1;
  clearTimeout(socket.authTimer);
  socket.authTimer = null;
  socket.user = null;
  for (const room of [...(socket.rooms ?? [])]) {
    if (room !== socket.id) socket.leave(room);
  }
}

// The session of this socket ended: tell the client why, then close the connection (no automatic reconnect).
function revokeSocket(socket, reason) {
  clearSocketAuth(socket);
  socket.emit('client:revoked', { reason });
  socket.disconnect?.(true);
}

// Exported for tests. Joins the user/role/tenant/session rooms only for a valid identity with a live session.
// Any previous identity is dropped first, so switching user in a tab, or a failed
// re-authentication, can never keep the earlier user's rooms.
// Resolves when done; the socket's generation decides whether a late result still counts.
export async function authenticateSocket(socket, token) {
  clearSocketAuth(socket);
  const gen = socket.authGen;
  if (!token) return socket.emit('auth.error', 'No token');
  let claims;
  try {
    claims = verifyAccessToken(token);          // HS256 only
  } catch {
    return socket.emit('auth.error', 'Invalid token');
  }
  // Same rule as requireAuth: a non-SUPER_ADMIN identity without a valid tenant
  // joins no rooms and receives no tenant data.
  if (!hasTenantContext(claims)) return socket.emit('auth.error', 'Tenant context required');

  let result;
  try {
    result = await checkAccess(claims, { active: false });
  } catch {
    // Database unreachable: fail closed, but nobody is signed out — the client retries with back-off.
    if (socket.authGen === gen) socket.emit('auth.unavailable');
    return undefined;
  }
  if (socket.authGen !== gen) return undefined;   // a newer authenticate / deauthenticate / disconnect won
  if (!result.ok) {
    // The session is gone (token without a session, ended, expired, idle, account changed).
    return revokeSocket(socket, result.reason);
  }
  // The check read the row before a cut-off committed: its disconnect found no socket in the room yet.
  const endedReason = recentlyEndedReason(result.user.sid);
  if (endedReason) return revokeSocket(socket, endedReason);

  const user = { ...result.user, exp: claims.exp };
  socket.user = user;
  // Between checks the session room carries revocations at once (sessions → disconnect after the commit).
  // At token expiry access ends as before: the client gets a fresh token from the page's shared refresh and
  // authenticates again.
  if (claims.exp) {
    socket.authTimer = setTimeout(() => {
      clearSocketAuth(socket);
      socket.emit('auth.error', 'Invalid token');
    }, Math.max(0, claims.exp * 1000 - Date.now()));
    socket.authTimer.unref?.();
  }
  socket.join(AUTHENTICATED_ROOM);
  socket.join(`user:${user.id}`);
  socket.join(`role:${user.role}`);
  if (user.tenantId) socket.join(`tenant:${user.tenantId}`);
  if (user.sid) socket.join(sessionRoom(user.sid));
  // …and once more after joining, so no ordering of the end event and the join leaves a live socket behind.
  const endedAfterJoin = recentlyEndedReason(user.sid);
  if (endedAfterJoin) return revokeSocket(socket, endedAfterJoin);
  socket.emit('authenticated', { userId: user.id, role: user.role });
  // Re-send ESL status now that we know the user — also seeds their
  // initial state with the current esl host/port which the UI displays.
  socket.emit('esl.status', eslStatus());
  return undefined;
}

/**
 * Disconnect every socket of the ended sessions (called after the database commit). Single backend process
 * (ecosystem.config.cjs): the in-memory adapter knows every socket. A second instance would only cut its own
 * sockets off at token expiry (≤ 15 min) — documented in BEHAVIOUR_CHANGES.md; no Redis adapter now.
 */
export function revokeSocketSessions(sids, reason, io = _io) {
  if (!io) return 0;
  let count = 0;
  for (const sid of sids) {
    const ids = io.sockets?.adapter?.rooms?.get(sessionRoom(sid));
    if (!ids) continue;
    for (const id of [...ids]) {
      const socket = io.sockets.sockets.get(id);
      if (!socket) continue;
      revokeSocket(socket, reason);
      count += 1;
    }
  }
  return count;
}

let unsubscribe = null;

export function initSocket(httpServer) {
  const io = new Server(httpServer, {
    cors: {
      origin:      config.cors.origins,
      credentials: true,
    },
    path: process.env.SOCKET_PATH || '/socket.io',
  });

  // Inject into ESL service so it can broadcast events
  _io = io;
  setSocketIO(io);
  unsubscribe?.();
  unsubscribe = onSessionsEnded((rows, reason) => revokeSocketSessions(rows.map(r => r.sid), reason, io));

  io.on('connection', (socket) => {
    // Nothing is sent before authentication: esl.status carries the ESL host and port.
    // The payload is whatever an unauthenticated client sends. Destructuring it
    // (`({ token } = {})`) threw on null, and socket.io runs listeners outside any
    // try/catch, so one message reached uncaughtException and exited the process.
    socket.on('authenticate', (payload) => {
      try {
        const attempt = authenticateSocket(socket, payload && typeof payload === 'object' ? payload.token : undefined);
        const gen = socket.authGen;               // set synchronously by this attempt
        attempt.catch(() => {
          if (socket.authGen !== gen) return;     // a newer attempt owns the socket now
          clearSocketAuth(socket);
          socket.emit('auth.error', 'Invalid token');
        });
      } catch {
        clearSocketAuth(socket);
        socket.emit('auth.error', 'Invalid token');
      }
    });
    socket.on('deauthenticate', () => clearSocketAuth(socket));

    socket.on('disconnect', () => clearSocketAuth(socket));
  });

  return io;
}
