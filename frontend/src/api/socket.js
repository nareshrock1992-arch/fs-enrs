import { io } from 'socket.io-client';
import { refreshAccessToken, isTokenExpired } from './client.js';
import {
  endSession, setServiceUnavailable, isTemporaryRefusal, isSigningOut, registerSignOutHooks,
} from './session.js';

export const socket = io('/', {
  path: import.meta.env.VITE_SOCKET_PATH || '/socket.io',
  autoConnect: true,
  reconnection: true,
  reconnectionDelay: 2000,
  reconnectionAttempts: Infinity,
  // Delay initial connection slightly so the token is available
  // (token is written to localStorage during login, which happens before
  // any page that imports this module is visited)
});

export function authenticateSocket(token) {
  if (token && socket.connected) {
    socket.emit('authenticate', { token });
  }
}

// Sign-out: the server drops this socket's rooms at once.
export function deauthenticateSocket() {
  if (socket.connected) socket.emit('deauthenticate');
}

const signedIn = () => !!localStorage.getItem('enrs_token');
const isTemporary = isTemporaryRefusal;          // no network, 429 or 5xx: retry, never sign out

// The socket never calls /auth/refresh itself: it uses the page's shared renewal
// (api/client.js), so a socket and the page cannot rotate the refresh cookie at the same time.
// Resolves a usable token, or null (signed out, ended, or the server is briefly unavailable).
async function renewed() {
  const r = await refreshAccessToken();
  if (r.token) return signedIn() ? r.token : null;           // not if the user signed out meanwhile
  if (isTemporary(r)) { scheduleRetry(); return null; }
  if (signedIn()) endSession(r.reason || 'expired');         // the server refused: the session has ended
  return null;
}

async function sendCurrentToken() {
  const token = localStorage.getItem('enrs_token');
  if (!token) return;
  const usable = isTokenExpired(token) ? await renewed() : token;
  if (usable) authenticateSocket(usable);
}

// Server could not check the session (auth.unavailable, or renewal hit a 5xx/no network):
// stay signed in and try again with back-off (2 s, 4 s, 8 s … at most 30 s).
const RETRY_MAX_MS = 30_000;
let retryAttempt = 0;
let retryTimer = null;
function scheduleRetry() {
  if (retryTimer || !signedIn()) return;
  setServiceUnavailable(true);
  const delay = Math.min(RETRY_MAX_MS, 2000 * 2 ** retryAttempt);
  retryAttempt += 1;
  retryTimer = setTimeout(() => { retryTimer = null; sendCurrentToken(); }, delay);
}

// Re-authenticate on every (re)connect with whatever token is current, renewed first if expired.
// This handles: initial connect, reconnect after network drop, token refresh.
socket.on('connect', () => { sendCurrentToken(); });

// Live events reach authenticated sockets only, and the server ends a socket's access
// when its token expires. Renew and retry, at most once until authentication succeeds,
// so a token the server keeps refusing cannot start a loop.
let retried = false;
socket.on('authenticated', () => {
  retried = false;
  retryAttempt = 0;
  setServiceUnavailable(false);
});
socket.on('auth.error', async (reason) => {
  if (reason !== 'Invalid token' || retried || isSigningOut()) return;
  if (!signedIn()) return;                                   // signed out: nothing to renew
  retried = true;
  const token = await renewed();
  if (token) authenticateSocket(token);
});
socket.on('auth.unavailable', () => scheduleRetry());

// This tab's own sign-out stops live access first; if the server could not sign out (503), resume.
registerSignOutHooks({
  stop: () => {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    deauthenticateSocket();
  },
  resume: () => { sendCurrentToken(); },
});

// The server ended this session (an administrator, a password or role change, timeout…):
// the same as a 401 session_revoked on an API call.
socket.on('client:revoked', (payload) => {
  if (isSigningOut()) return;                                // our own sign-out, not a revoke
  const reason = typeof payload === 'string' ? payload : payload?.reason;
  endSession(reason || 'revoked');
});
