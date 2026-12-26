// dotenv is loaded by load-env.js at the server.js entry point.
// Do NOT call dotenv.config() here — that would use process.cwd() which
// may be wrong under PM2, and would re-parse .env after env vars are set.
import { fsConfig } from './fsConfig.js';

// All configuration read from environment variables.
// Never hardcode secrets — change them in .env only.
export { fsConfig };

// 0d: a whole number from the environment inside [min, max]; anything else falls back to the safe default and
// is reported once at start (validateEnvironment). Never throws: a typo must not stop the backend.
export const configWarnings = [];
function boundedInt(name, def, min, max) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return def;
  const s = String(raw).trim();
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (Number.isInteger(n) && n >= min && n <= max) return n;
  configWarnings.push(`${name}="${s.slice(0, 20)}" is not a whole number from ${min} to ${max}; using ${def}.`);
  return def;
}

// 0d: optional reverse-proxy trust (TRUST_PROXY). Accepted: empty/"off" (default: req.ip is the direct peer), a hop
// count 1–5, or "loopback" / "uniquelocal" / "linklocal" (comma lists allowed). Anything else — also "true" or
// addresses — is ignored with a start-up warning, like boundedInt. Returns undefined (off), a number or a string.
const TRUST_PROXY_NAMES = new Set(['loopback', 'uniquelocal', 'linklocal']);
export function parseTrustProxy(raw, warnings = configWarnings) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '' || s === 'off') return undefined;
  if (/^[1-5]$/.test(s)) return Number(s);
  const parts = s.split(',').map((x) => x.trim());
  if (parts.length && parts.every((x) => TRUST_PROXY_NAMES.has(x))) return [...new Set(parts)].join(',');
  warnings.push(`TRUST_PROXY="${String(raw).trim().slice(0, 40)}" is not off, a hop count 1-5 or loopback/uniquelocal/linklocal; ignored (proxy not trusted).`);
  return undefined;
}

export const config = {
  env:  process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT) || 4100,

  db: {
    host:     process.env.DB_HOST     || 'localhost',
    port:     Number(process.env.DB_PORT) || 5432,
    name:     process.env.DB_NAME     || 'fs_enrs',
    user:     process.env.DB_USER     || 'fs_enrs',
    password: process.env.DB_PASSWORD || 'changeme',
    ssl:      process.env.DB_SSL === 'true',
  },

  jwt: {
    accessSecret:  process.env.JWT_ACCESS_SECRET  || 'CHANGE_ME_access_secret_32plus',
    refreshSecret: process.env.JWT_REFRESH_SECRET || 'CHANGE_ME_refresh_secret_32plus',
    accessExpiry:  process.env.JWT_ACCESS_EXPIRY  || '15m',
    // 0d: no longer used — a refresh token now lives exactly as long as its session (sessions.maxHours).
    refreshExpiry: process.env.JWT_REFRESH_EXPIRY || '7d',
  },

  // 0d sessions (owner decisions D0d-2 / D0d-3, 2026-12-26). Idle counts real user activity only.
  sessions: {
    idleMinutes:          boundedInt('SESSION_IDLE_MINUTES', 30, 5, 1440),
    maxHours:             boundedInt('SESSION_MAX_HOURS', 12, 1, 168),
    // D0d-3: while the user's tenant has a live ERS conference or ENS campaign, idleness does not sign out —
    // for at most this many minutes after the last real activity (never past maxHours). 0 = no exception.
    liveEmergencyMinutes: boundedInt('SESSION_LIVE_EMERGENCY_MINUTES', 120, 0, 120),
  },

  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),

  esl: {
    host:        process.env.ESL_HOST        || '127.0.0.1',
    port:        Number(process.env.ESL_PORT) || 8021,
    password:    process.env.ESL_PASSWORD    || 'ClueCon',
    reconnectMs: Number(process.env.ESL_RECONNECT_MS) || 3000,
    // SIP domain used for sofia/internal/<ext>@<domain> dial strings
    // (dialResolver.js). Was referenced here before but never defined —
    // always silently fell through to the 127.0.0.1 default.
    domain:      process.env.SIP_DOMAIN || process.env.ESL_DOMAIN || '127.0.0.1',
  },

  cors: {
    // Comma-separated list of allowed origins
    origins: (process.env.CORS_ORIGIN || 'http://localhost:8100')
      .split(',').map(o => o.trim()),
  },

  uploads: {
    dir: process.env.UPLOAD_DIR || './uploads',
    maxSizeMb: Number(process.env.UPLOAD_MAX_MB) || 50,
  },

  fs: fsConfig,

  // 0-G2: key file for SIP trunk passwords stored encrypted (services/secretBox.js). Optional — the
  // backend starts without it; then new trunk passwords cannot be saved and encrypted-only ones cannot
  // be deployed. The file holds 64 hex characters (openssl rand -hex 32), readable only by the backend.
  // GATEWAY_KEY_FILE_OLD: the previous key during a rotation (npm run gateway:rekey).
  gatewaySecrets: {
    keyFile:    process.env.GATEWAY_KEY_FILE     || '',
    oldKeyFile: process.env.GATEWAY_KEY_FILE_OLD || '',
  },

  freeswitch: {
    // URL that FreeSWITCH Lua scripts use to reach this backend
    apiUrl:         process.env.ENRS_API_URL       || `http://127.0.0.1:${Number(process.env.PORT) || 4100}`,
    // TTS engine string passed to FreeSWITCH speak application: "engine|voice"
    ttsEngine:      process.env.FS_TTS_ENGINE       || 'flite|kal',
    // SIP gateway name in FreeSWITCH for outbound ENS campaign calls
    defaultGateway: process.env.FS_DEFAULT_GATEWAY  || 'default',
    // SIP domain for P-Asserted-Identity headers (e.g. "yerp.com").
    // Per-gateway sip_domain takes priority; this is the global fallback.
    // Leave empty ('') to suppress PAI when no gateway sip_domain is set.
    sipDomain:      process.env.FS_SIP_DOMAIN        || '',
  },

  // Piper TTS synthesis service.
  // Docker: PIPER_BACKEND_URL=http://piper:5000 (set by docker-compose; Docker DNS).
  // Source-level DEV: PIPER_BACKEND_URL=http://127.0.0.1:5002 (set in backend/.env.dev).
  // The backend (ENS pre-synthesis via piperClient.js) calls this service.
  // IVR Lua scripts use PIPER_LUA_URL (host loopback), injected by deploymentEngine.js.
  piper: {
    // Base URL the backend container uses to reach Piper (Docker service name resolves inside container)
    url:            process.env.PIPER_BACKEND_URL     || 'http://piper:5000',
    // Default voice model name (must be registered in Piper's VOICE_REGISTRY)
    defaultVoice:   process.env.PIPER_DEFAULT_VOICE   || 'en_US-lessac-medium',
    // HTTP request timeout for synthesis calls (ms).
    // lessac-medium cold synthesis takes 12-16s — 30s gives safe headroom.
    timeoutMs:      Number(process.env.PIPER_TIMEOUT_MS)     || 30000,
    // Target output sample rate — must match FreeSWITCH codec profile
    // Verify: fs_cli -x "global_getvar default_sample_rate"
    sampleRate:     Number(process.env.PIPER_SAMPLE_RATE)    || 8000,
    // Max concurrent synthesis requests (matches Piper's PIPER_MAX_CONCURRENT)
    maxConcurrent:  Number(process.env.PIPER_MAX_CONCURRENT) || 2,
  },
};
