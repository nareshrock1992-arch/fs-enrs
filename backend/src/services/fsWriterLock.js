/**
 * The shared FreeSWITCH writer lock, protocol v1 (PR-E1; design FS-ENGINEERING/feature-briefs/pbx-w0-pre-writer-lock-design.md
 * v2, owner-approved 2027-01-02). FS-ENRS and FS-CC write into the same FreeSWITCH folders and both run reloadxml; their
 * databases are separate, so an advisory lock cannot be shared. This lock can: it is a kernel flock on one fixed file.
 *
 * How it is held (design §3). Node has no flock of its own, so each critical section starts one small child:
 *     flock -x -n <lock dir>/.fs-writer.lock sh -c 'echo LOCKED; exec cat >/dev/null'
 * (fixed arguments, no shell for the outer command; util-linux and BusyBox both understand -x -n). The child prints
 * LOCKED once the kernel lock is held and keeps it for as long as its stdin pipe is open:
 *   - the holder releases by closing that pipe (nobody else has it: only the holder can release);
 *   - if this process dies, the pipe closes, the child ends, and the kernel releases the lock;
 *   - if the child dies, the kernel releases the lock and this process sees the child's exit (fencing below).
 * A living holder is never taken over, whatever it does (design §2): a paused writer keeps the lock; the other product
 * waits at most lockLimits.waitMs and then writes nothing. The lock file is never deleted.
 *
 * Fencing (design §4): right after LOCKED the holder adds one to the generation counter in .fs-writer.fence (temp file,
 * fsync, rename) and keeps the value. Before every mutation (each rename, restore, reloadxml / reload) the caller runs
 * fenceMutation() synchronously, in the same tick as the mutation call: the session is not lost (the child's exit /
 * error event marks it), the child is alive, and the fence file still holds our generation. Otherwise LockLostError.
 * A mutation path that runs outside any lock session gets LockRequiredError: an unwired path fails closed.
 *
 * .fs-writer.owner.json says who holds the lock, for messages and the health page only; it never decides anything.
 *
 * The same protocol (file names, v:1, generation rules) is used by FS-CC (PR-E2, backend/utils/fsWriterLock.js).
 */

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
// The real timers and a monotonic clock: the lock's waits, watchdog and deadlines must not depend on a faked global
// clock (tests fake setTimeout / Date for FreeSWITCH waits) or on a wall-clock jump.
import { setTimeout as realSetTimeout, clearTimeout as realClearTimeout } from 'timers';
import { fsConfig } from '../config/fsConfig.js';
import { logger } from '../infrastructure/logger.js';

export const PROTOCOL_VERSION = 1;
export const PRODUCT = 'fs-enrs';
export const LOCK_NAME = '.fs-writer.lock';
export const FENCE_NAME = '.fs-writer.fence';
export const OWNER_NAME = '.fs-writer.owner.json';
const PRODUCT_WORDS = { 'fs-enrs': 'FS-ENRS', 'fs-cc': 'FS-CC' };

// Defaults from the design (45 s wait, 120 s maximum hold). An object so tests can lower them.
export const lockLimits = {
  waitMs: 45000,        // a waiter gives up after this and writes nothing
  maxHoldMs: 120000,    // the holder's own watchdog ends its critical section after this
  retryMinMs: 100,      // busy: wait a random 100–400 ms, then try again
  retryMaxMs: 400,
  startMs: 5000,        // the child must say LOCKED or exit within this
  releaseMs: 3000,      // after closing the pipe, the child must exit within this (then SIGKILL)
  probeMs: 2000,        // health probe
  probeCacheMs: 5000,   // review fix: at most one health probe per 5 s (a probe flood must never make writers see "busy")
};

// Test seams (failure injection): statfs, the environment the child is started with (PATH without flock).
export const lockHooks = {
  statfs: (p) => fs.statfsSync(p),
  spawnEnv: null,
};

// statfs f_type magic numbers (linux/magic.h). Network and stacked filesystems are refused (design §5.5 / §7): the
// lock, the fence and the atomic rename are only safe on one local filesystem shared through the same kernel.
const FS_TYPES = new Map([
  [0xEF53, 'ext4'], [0x58465342, 'xfs'], [0x9123683E, 'btrfs'], [0x01021994, 'tmpfs'], [0x2FC12FC1, 'zfs'],
  [0x6969, 'nfs'], [0x517B, 'smb'], [0xFF534D42, 'cifs'], [0xFE534D42, 'smb2'], [0x65735546, 'fuse'],
  [0x794C7630, 'overlay'], [0x01021997, '9p'], [0x00C36400, 'ceph'], [0x5346414F, 'afs'], [0x73757245, 'coda'],
]);
export const UNSAFE_FS_TYPES = Object.freeze(['nfs', 'smb', 'cifs', 'smb2', 'fuse', 'overlay', '9p', 'ceph', 'afs', 'coda']);

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/**
 * Review fix (security): the flock child gets only what it needs to find and run flock — PATH, and the locale if set —
 * never the backend's own environment (database password, internal key, …).
 */
function childEnv() {
  const src = lockHooks.spawnEnv ?? process.env;
  const env = { PATH: src.PATH ?? '/usr/sbin:/usr/bin:/sbin:/bin' };
  for (const k of ['LANG', 'LC_ALL']) if (src[k] != null) env[k] = src[k];
  return env;
}
const monoMs = () => Number(process.hrtime.bigint() / 1000000n);
const STALE_TEMP_MS = 10 * 60 * 1000;
const TEMP_RE = /^\.fs-writer\.(?:fence|owner\.json)\.\d+\.[0-9a-f]{12}\.tmp$/;

// ── Errors ─────────────────────────────────────────────────────────────────────────────────────────────

/** A refusal before anything was changed: 409 with a plain-words httpBody (like every FS-ENRS write refusal). */
function lockError(code, message, extra = {}) {
  return Object.assign(new Error(message), { name: 'FsWriterLockError', status: 409, code, httpBody: { error: message, code }, ...extra });
}

/** The lock was lost (child gone, fence moved, maximum hold reached, already released): no further mutation. */
export class LockLostError extends Error {
  constructor(reason) {
    const message = 'FS-ENRS lost its hold on the FreeSWITCH writer lock during this change, so it stopped and changed nothing more. ' +
      'Check the result, then try again.';
    super(message);
    this.name = 'LockLostError';
    this.code = 'FS_WRITER_LOCK_LOST';
    this.reason = reason;
    this.status = 409;
    this.httpBody = { error: message, code: this.code };
  }
}

/** A FreeSWITCH mutation was attempted outside any writer-lock session: a wiring bug, refused. */
export class LockRequiredError extends Error {
  constructor() {
    const message = 'FS-ENRS tried to change a FreeSWITCH file without holding the FreeSWITCH writer lock, so nothing was changed.';
    super(message);
    this.name = 'LockRequiredError';
    this.code = 'FS_WRITER_LOCK_REQUIRED';
    this.status = 500;
  }
}

const sinceWords = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? ` since ${new Date(t).toISOString().slice(11, 16)} UTC` : '';
};

function busyError(owner) {
  const who = owner && PRODUCT_WORDS[owner.product];
  const message = who
    ? `FreeSWITCH is being updated by ${who}${owner.purpose ? ` (${String(owner.purpose).slice(0, 60)})` : ''}${sinceWords(owner.acquired_at)}, ` +
      'so FS-ENRS changed nothing. Try again in a minute.'
    : 'FreeSWITCH is being updated by another program, so FS-ENRS changed nothing. Try again in a minute.';
  return lockError('FS_WRITER_LOCK_BUSY', message, { holder: owner ?? null });
}

const noFlockError = () => lockError('FS_WRITER_LOCK_NO_FLOCK',
  'FS-ENRS cannot lock the FreeSWITCH folder because the "flock" program is missing on this server, so it changed nothing. ' +
  'Ask the server operator to install flock (util-linux or BusyBox).');

const lockFailed = (detail) => lockError('FS_WRITER_LOCK_FAILED',
  'FS-ENRS could not lock the FreeSWITCH folder, so it changed nothing. Ask the server operator to check the FreeSWITCH folder.',
  { detail });

// ── Folder checks (fail closed) ────────────────────────────────────────────────────────────────────────

/** statfs type name of the folder: 'ext4' | … | 'unknown' (statfs unavailable: allowed, logged) | hex for unlisted. */
function folderFsType(dir) {
  let st;
  try {
    st = lockHooks.statfs(dir);
  } catch (err) {
    logger.warn({ module: 'fsWriterLock', dir, err: err.code || err.message }, 'FreeSWITCH writer lock: the filesystem type could not be read; treated as local');
    return 'unknown';
  }
  const type = Number(st?.type) >>> 0;
  return FS_TYPES.get(type) ?? `0x${type.toString(16)}`;
}

/**
 * Checks the lock folder and the lock file before every acquisition. Throws a refusal; never changes anything except
 * creating the lock file (0660) when it is not there yet. create=false (health): a missing lock file is reported.
 */
function preflight(lockDir, { create = true } = {}) {
  if (!lockDir || !path.isAbsolute(lockDir)) {
    throw lockError('FS_WRITER_LOCK_FOLDER_MISSING',
      'The FreeSWITCH folder for the writer lock is not set to an absolute path, so FS-ENRS changed nothing. Ask the server operator to check FS_CONF_DIR / FS_WRITER_LOCK_DIR.');
  }
  let st;
  try { st = fs.statSync(lockDir); } catch (err) {
    throw lockError('FS_WRITER_LOCK_FOLDER_MISSING',
      'The FreeSWITCH folder for the writer lock does not exist or cannot be read, so FS-ENRS changed nothing. Ask the server operator to check FS_CONF_DIR / FS_WRITER_LOCK_DIR.',
      { detail: err.code });
  }
  if (!st.isDirectory()) {
    throw lockError('FS_WRITER_LOCK_FOLDER_MISSING',
      'The FreeSWITCH folder for the writer lock is not a folder, so FS-ENRS changed nothing. Ask the server operator to check FS_CONF_DIR / FS_WRITER_LOCK_DIR.');
  }
  // Review fix R5 (security): a world-writable folder (as checkFolder refuses for the managed files) lets any local
  // user create or swap the lock, fence and owner files — no safe lock there.
  if (process.platform !== 'win32' && (st.mode & 0o002)) {
    throw lockError('FS_WRITER_LOCK_FOLDER_WORLD_WRITABLE',
      'The FreeSWITCH folder for the writer lock can be changed by every user on the server, so the lock is not safe there and FS-ENRS changed nothing. ' +
      'Ask the server operator to remove write access for others from that folder (chmod o-w).');
  }
  try { fs.accessSync(lockDir, fs.constants.W_OK | fs.constants.X_OK); } catch (err) {
    throw lockError('FS_WRITER_LOCK_FOLDER_NOT_WRITABLE', err.code === 'EROFS'
      ? 'The FreeSWITCH folder is mounted read-only for FS-ENRS, so it cannot take the writer lock and changed nothing. Ask the server operator to give FS-ENRS a read-write mount.'
      : 'FS-ENRS is not allowed to write into the FreeSWITCH folder, so it cannot take the writer lock and changed nothing. Ask the server operator to give FS-ENRS write access to that folder.',
    { detail: err.code });
  }
  const fsType = folderFsType(lockDir);
  if (UNSAFE_FS_TYPES.includes(fsType)) {
    throw lockError('FS_WRITER_LOCK_NETWORK_FS',
      `The FreeSWITCH folder is on a network filesystem (${fsType}), where the writer lock is not safe, so FS-ENRS changed nothing. ` +
      'Use the delivery agent (REL-14) for a remote FreeSWITCH server.', { fsType });
  }
  const lockPath = path.join(lockDir, LOCK_NAME);
  let lst = null;
  try { lst = fs.lstatSync(lockPath); } catch (err) {
    if (err.code !== 'ENOENT') throw lockFailed(err.code);
  }
  if (!lst && create) {
    try {
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW, 0o660);
      try { fs.fchmodSync(fd, 0o660); } catch { /* the umask may narrow it; flock only needs to open it */ }
      fs.closeSync(fd);
    } catch (err) {
      if (err.code !== 'EEXIST') {
        throw lockError('FS_WRITER_LOCK_FOLDER_NOT_WRITABLE',
          'FS-ENRS cannot create its lock file in the FreeSWITCH folder, so it changed nothing. Ask the server operator to give FS-ENRS write access to that folder.',
          { detail: err.code });
      }
    }
    lst = fs.lstatSync(lockPath);
  }
  // Never a link, folder or special file: two products locking two different inodes would both "hold" the lock.
  if (lst && !lst.isFile()) {
    throw lockError('FS_WRITER_LOCK_FILE_INVALID',
      'The FreeSWITCH writer lock file is not a regular file, so FS-ENRS changed nothing. Ask the server operator to check it.');
  }
  return { lockPath, lockExists: Boolean(lst), fsType, dev: st.dev, ino: st.ino };
}

// ── Small files: fence and owner ───────────────────────────────────────────────────────────────────────

function fsyncFolder(dir) {
  let fd = null;
  try { fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd); } catch { /* not supported everywhere; the rename is still atomic */ } finally {
    if (fd != null) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

/** temp (same folder, exclusive, 0660) → write → fsync → rename over target → fsync folder. Throws on any failure. */
function writeSmallFile(target, text) {
  const tmp = path.join(path.dirname(target), `${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW, 0o660);
    try { fs.fchmodSync(fd, 0o660); } catch { /* umask */ }
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
    fsyncFolder(path.dirname(target));
  } catch (err) {
    if (fd != null) try { fs.closeSync(fd); } catch { /* closed */ }
    try { fs.unlinkSync(tmp); } catch { /* not created, or renamed */ }
    throw err;
  }
}

/** Temp files of the fence / owner file left by a crash: own user, regular file, older than 10 minutes. */
function sweepStaleTemps(lockDir) {
  let names;
  try { names = fs.readdirSync(lockDir); } catch { return; }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const n of names) {
    if (!TEMP_RE.test(n)) continue;
    const p = path.join(lockDir, n);
    try {
      const st = fs.lstatSync(p);
      if (st.isFile() && (uid == null || st.uid === uid) && Date.now() - st.mtimeMs > STALE_TEMP_MS) fs.unlinkSync(p);
    } catch { /* best effort */ }
  }
}

let lastGeneration = 0;   // the highest generation this process has seen (a floor for a repaired fence)

/**
 * The new holder's generation: the fence counter + 1, written back (temp + fsync + rename) and read back. A missing
 * fence starts at 1. An unreadable or corrupt fence is repaired: the previous value is unknown, so the new one is above
 * every counter value ever used (max(last seen, now in ms) + 1), never equal to an old holder's. Throws when the fence
 * cannot be written or read back: the lock is then not safely held.
 */
function bumpFence(lockDir) {
  const p = path.join(lockDir, FENCE_NAME);
  let prev = 0;
  let repaired = null;
  try {
    const m = /^\s*(\d{1,15})\s*$/.exec(fs.readFileSync(p, 'utf8'));
    if (m) prev = Number(m[1]);
    else repaired = 'corrupt';
  } catch (err) {
    if (err.code !== 'ENOENT') repaired = err.code || 'unreadable';
  }
  const gen = repaired ? Math.max(prev, lastGeneration, Date.now()) + 1 : prev + 1;
  if (repaired) logger.warn({ module: 'fsWriterLock', fence: repaired, generation: gen }, 'FreeSWITCH writer lock: the fence file was unreadable or corrupt and was repaired');
  writeSmallFile(p, `${gen}\n`);
  if (fs.readFileSync(p, 'utf8').trim() !== String(gen)) throw new Error('fence read-back mismatch');
  lastGeneration = Math.max(lastGeneration, gen);
  return gen;
}

/** The owner file as written by any product, or null (missing, unreadable, corrupt: never an error). */
export function readOwnerFile(lockDir) {
  try {
    const raw = fs.readFileSync(path.join(lockDir, OWNER_NAME), 'utf8');
    if (raw.length > 4096) return null;
    const o = JSON.parse(raw);
    return o && typeof o === 'object' && o.v === PROTOCOL_VERSION ? o : null;
  } catch {
    return null;
  }
}

// F19: set when the other product recorded a different folder identity (dev/ino) than this process sees.
let folderMismatch = null;

function writeOwnerFile(session, pre) {
  const prev = readOwnerFile(session.lockDir);
  if (prev && prev.product !== PRODUCT && prev.dev != null && prev.ino != null) {
    if (Number(prev.dev) !== pre.dev || Number(prev.ino) !== pre.ino) {
      folderMismatch = { product: prev.product, their: { dev: prev.dev, ino: prev.ino }, ours: { dev: pre.dev, ino: pre.ino }, seen_at: new Date().toISOString() };
      logger.error({ module: 'fsWriterLock', ...folderMismatch }, 'FreeSWITCH writer lock: the products do not share the same FreeSWITCH folder (different folder identity)');
    } else {
      folderMismatch = null;
    }
  }
  const info = {
    v: PROTOCOL_VERSION, product: PRODUCT, purpose: session.purpose, generation: session.generation,
    host: os.hostname(), pid: process.pid, acquired_at: new Date(session.acquiredAt).toISOString(), dev: pre.dev, ino: pre.ino,
  };
  try {
    writeSmallFile(path.join(session.lockDir, OWNER_NAME), `${JSON.stringify(info)}\n`);
  } catch (err) {
    // Diagnostics only: the lock itself is held by the kernel and fenced by the generation.
    logger.warn({ module: 'fsWriterLock', err: err.code || err.message }, 'FreeSWITCH writer lock: the owner file could not be written (diagnostics only)');
  }
}

// ── The lock-holder child ──────────────────────────────────────────────────────────────────────────────

const HOLDER_ARGS = (lockPath) => ['-x', '-n', lockPath, 'sh', '-c', 'echo LOCKED; exec cat >/dev/null'];

/** One attempt: { child } when held, { busy: true } when another process holds it. Throws on any other outcome. */
function tryOnce(lockPath, limits) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('flock', HOLDER_ARGS(lockPath), { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv(), windowsHide: true });
    } catch (err) {
      reject(err.code === 'ENOENT' ? noFlockError() : lockFailed(err.code || err.message));
      return;
    }
    let out = '';
    let errText = '';
    let done = false;
    const finish = (fn) => { if (!done) { done = true; realClearTimeout(timer); fn(); } };
    const timer = realSetTimeout(() => finish(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      reject(lockFailed('flock did not answer'));
    }), limits.startMs);
    child.stdin.on('error', () => { /* EPIPE when the child ends first */ });
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('LOCKED\n')) finish(() => resolve({ child }));
    });
    child.stderr.on('data', (d) => { if (errText.length < 400) errText += d; });
    child.on('error', (err) => finish(() => reject(err.code === 'ENOENT' ? noFlockError() : lockFailed(err.code || err.message))));
    child.on('exit', (code, signal) => finish(() => {
      if (code === 1) resolve({ busy: true });
      else reject(lockFailed(`flock ended (${code ?? signal}) ${errText.trim().slice(0, 200)}`.trim()));
    }));
  });
}

function waitExit(session, ms) {
  if (session.exited) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = realSetTimeout(() => resolve(false), ms);
    session.child.once('exit', () => { realClearTimeout(t); resolve(true); });
  });
}

let current = null;   // this process's active session (health page)

function markLost(session, reason) {
  if (session.lost) return;
  session.lost = reason;
  logger.error({ module: 'fsWriterLock', reason, purpose: session.purpose, generation: session.generation },
    'FreeSWITCH writer lock lost: no further FreeSWITCH change in this section');
}

/** Release by the holder only: close its own child's pipe, wait for the exit (bounded, then SIGKILL). Idempotent. */
function releaseSession(session) {
  if (session.releasing) return session.releasing;
  session.released = true;
  realClearTimeout(session.watchdog);
  session.releasing = (async () => {
    try { session.child.stdin.end(); } catch { /* closed */ }
    if (!(await waitExit(session, session.limits.releaseMs))) {
      logger.warn({ module: 'fsWriterLock', purpose: session.purpose }, 'FreeSWITCH writer lock: the lock holder did not end after release; killed');
      try { session.child.kill('SIGKILL'); } catch { /* gone */ }
      await waitExit(session, 1000);
    }
    if (current === session) current = null;
  })();
  return session.releasing;
}

/**
 * Acquires the lock (waits at most limits.waitMs). Returns the session; the caller must release() it in a finally —
 * withFsWriterLock does this. Throws a 409 refusal (nothing changed) when busy or when the folder is not safe.
 * opts: { lockDir, limits }.
 */
export async function acquireFsWriterLock(purpose, opts = {}) {
  const limits = { ...lockLimits, ...(opts.limits || {}) };
  const lockDir = opts.lockDir ?? fsConfig.writerLockDir;
  const pre = preflight(lockDir);
  sweepStaleTemps(lockDir);
  const deadline = monoMs() + limits.waitMs;
  let child = null;
  for (;;) {
    const attempt = await tryOnce(pre.lockPath, limits);
    if (attempt.child) { child = attempt.child; break; }
    const left = deadline - monoMs();
    if (left <= 0) {
      const owner = readOwnerFile(lockDir);
      logger.warn({ module: 'fsWriterLock', purpose, holder: owner ? { product: owner.product, purpose: owner.purpose, since: owner.acquired_at } : null },
        'FreeSWITCH writer lock busy: gave up, nothing changed');
      throw busyError(owner);
    }
    const wait = limits.retryMinMs + Math.floor(Math.random() * Math.max(1, limits.retryMaxMs - limits.retryMinMs));
    await new Promise((r) => realSetTimeout(r, Math.min(wait, left)));
  }

  const session = {
    purpose: String(purpose || 'change'), child, pid: child.pid, lockDir, fencePath: path.join(lockDir, FENCE_NAME),
    generation: null, lost: null, released: false, releasing: null, exited: false, acquiredAt: Date.now(), limits, watchdog: null,
  };
  child.on('exit', () => {
    session.exited = true;
    if (!session.released) markLost(session, 'child_exit');
  });
  child.on('error', () => { if (!session.released) markLost(session, 'child_error'); });
  if (child.exitCode !== null || child.signalCode !== null) { session.exited = true; markLost(session, 'child_exit'); }

  try {
    session.generation = bumpFence(lockDir);
  } catch (err) {
    logger.error({ module: 'fsWriterLock', err: err.code || err.message }, 'FreeSWITCH writer lock: the fence could not be written; nothing changed');
    await releaseSession(session);
    throw lockError('FS_WRITER_LOCK_FENCE_FAILED',
      'FS-ENRS could not record its turn in the FreeSWITCH writer lock, so it changed nothing. Ask the server operator to check the FreeSWITCH folder.',
      { detail: err.code || err.message });
  }
  writeOwnerFile(session, pre);
  // Maximum hold (design §5.4): the section is ended with LockLostError semantics and the lock is let go, so a holder
  // that is alive but stuck can block the other product for at most this long.
  session.watchdog = realSetTimeout(() => {
    if (session.released) return;
    markLost(session, 'max_hold');
    releaseSession(session);
  }, limits.maxHoldMs);
  session.watchdog.unref?.();
  current = session;
  return Object.assign(session, { release: () => releaseSession(session) });
}

// ── Sessions in the async context ──────────────────────────────────────────────────────────────────────

const als = new AsyncLocalStorage();

/** Synchronous check that `session` still holds the lock. Throws LockLostError (and marks the session lost). */
export function assertHeld(session) {
  if (session.lost) throw new LockLostError(session.lost);
  if (session.released) throw new LockLostError('released');
  if (session.exited || session.child.exitCode !== null || session.child.signalCode !== null) {
    markLost(session, 'child_exit');
    throw new LockLostError('child_exit');
  }
  try { process.kill(session.pid, 0); } catch {
    markLost(session, 'child_gone');
    throw new LockLostError('child_gone');
  }
  let text;
  try { text = fs.readFileSync(session.fencePath, 'utf8'); } catch {
    markLost(session, 'fence_unreadable');
    throw new LockLostError('fence_unreadable');
  }
  if (text.trim() !== String(session.generation)) {
    markLost(session, 'fence_changed');
    throw new LockLostError('fence_changed');
  }
}

/**
 * Call synchronously right before each FreeSWITCH mutation (rename, link, unlink of a live file, reloadxml, reload),
 * with no await in between. No session → LockRequiredError; lost session → LockLostError.
 */
export function fenceMutation() {
  const store = als.getStore();
  if (!store || !store.session) throw new LockRequiredError();
  assertHeld(store.session);
}

/** The generation of the session in the current context, or null. */
export function currentFsWriterGeneration() {
  const s = als.getStore()?.session;
  return s && !s.released && !s.lost ? s.generation : null;
}

/**
 * Runs fn holding the lock, released in a finally (on success, error and LockLostError). A call inside a section that
 * already holds it reuses that session (no self-deadlock); inside a lost section it throws LockLostError at once (a
 * lost section never takes a new lock to go on).
 */
export async function withFsWriterLock(purpose, fn, opts = {}) {
  const store = als.getStore();
  const s = store?.session;
  if (s && !s.released) {
    assertHeld(s);
    return fn();
  }
  if (s?.lost) throw new LockLostError(s.lost);
  if (store) {
    // Review fix: release the session THIS call took (a concurrent call in the same scope may have replaced
    // store.session meanwhile; releasing that one would end another section's lock).
    const mine = await acquireFsWriterLock(purpose, opts);
    store.session = mine;
    try { return await fn(); } finally { await mine.release(); }
  }
  return als.run({ session: null }, async () => {
    const mine = await acquireFsWriterLock(purpose, opts);
    als.getStore().session = mine;
    try { return await fn(); } finally { await mine.release(); }
  });
}

/**
 * A section whose lock is taken later, after other locks (gateway deploy / removal take it under the database server
 * lock): fn runs in a context where acquireInScope() takes the lock and releaseInScope() lets it go early; the lock is
 * released at the end of fn in any case.
 */
export function withFsWriterScope(fn) {
  return als.run({ session: null }, async () => {
    try { return await fn(); } finally { await als.getStore().session?.release(); }
  });
}

/** Takes the lock inside withFsWriterScope (reuses it when held). Throws the acquisition refusals. */
export async function acquireInScope(purpose, opts = {}) {
  const store = als.getStore();
  if (!store) throw new LockRequiredError();
  const s = store.session;
  if (s && !s.released) { assertHeld(s); return s; }
  if (s?.lost) throw new LockLostError(s.lost);
  store.session = await acquireFsWriterLock(purpose, opts);
  return store.session;
}

/** Lets the lock go early inside withFsWriterScope (after the last FreeSWITCH step, before database updates). */
export async function releaseInScope() {
  await als.getStore()?.session?.release();
}

// ── Health / diagnostics ───────────────────────────────────────────────────────────────────────────────

function flockOnPath() {
  const env = lockHooks.spawnEnv ?? process.env;
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    try { fs.accessSync(path.join(dir, 'flock'), fs.constants.X_OK); return true; } catch { /* next */ }
  }
  return false;
}

/**
 * Review fix (security): the probe result is kept for limits.probeCacheMs and concurrent callers share one probe, so
 * however often the health / diagnostics pages are asked, at most one shared-lock probe runs per 5 s.
 */
let probeCache = null;   // { lockPath, at, promise }
function probeFreeCached(lockPath, limits) {
  const now = monoMs();
  if (probeCache && probeCache.lockPath === lockPath && now - probeCache.at < limits.probeCacheMs) return probeCache.promise;
  const promise = probeFree(lockPath, limits);
  probeCache = { lockPath, at: now, promise };
  return promise;
}

/** Is the lock free right now? true | false | null (unknown). A shared, non-blocking probe: it never waits. */
function probeFree(lockPath, limits) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn('flock', ['-s', '-n', lockPath, 'true'], { stdio: 'ignore', env: childEnv(), windowsHide: true }); } catch { resolve(null); return; }
    const t = realSetTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(null); }, limits.probeMs);
    child.on('error', () => { realClearTimeout(t); resolve(null); });
    child.on('exit', (code) => { realClearTimeout(t); resolve(code === 0 ? true : code === 1 ? false : null); });
  });
}

/**
 * State for the health and diagnostics pages: { lock_dir, fs_type, flock_available, problem, message, held, held_by,
 * held_since, held_for_ms, held_too_long, own, shared_folder_mismatch }. Never throws, never waits for the lock.
 * opts.probe === false (the open /health/ready): no probe process at all — only this process's own session is
 * reported; whether another product holds the lock is then unknown (held: null).
 */
export async function getWriterLockState(opts = {}) {
  const limits = { ...lockLimits, ...(opts.limits || {}) };
  const lockDir = opts.lockDir ?? fsConfig.writerLockDir;
  const state = {
    protocol: PROTOCOL_VERSION, lock_dir: lockDir, fs_type: null, flock_available: flockOnPath(), problem: null, message: null,
    held: null, held_by: null, held_purpose: null, held_since: null, held_for_ms: null, held_too_long: false, own: null,
    shared_folder_mismatch: folderMismatch,
  };
  let pre;
  try { pre = preflight(lockDir, { create: false }); } catch (err) {
    state.problem = err.code;
    state.message = err.message;
    return state;
  }
  state.fs_type = pre.fsType;
  if (!state.flock_available) {
    state.problem = 'FS_WRITER_LOCK_NO_FLOCK';
    state.message = noFlockError().message;
    return state;
  }
  if (current && !current.released) {
    state.held = true;
    state.own = { purpose: current.purpose, generation: current.generation, since: new Date(current.acquiredAt).toISOString() };
    state.held_by = PRODUCT_WORDS[PRODUCT];
    state.held_purpose = current.purpose;
    state.held_since = state.own.since;
  } else if (!pre.lockExists) {
    state.held = false;
  } else if (opts.probe === false) {
    state.held = null;
  } else {
    const free = await probeFreeCached(pre.lockPath, limits);
    state.held = free == null ? null : !free;
    if (state.held) {
      const owner = readOwnerFile(lockDir);
      if (owner) {
        state.held_by = PRODUCT_WORDS[owner.product] || String(owner.product).slice(0, 20);
        state.held_purpose = owner.purpose ?? null;
        state.held_since = owner.acquired_at ?? null;
      }
    }
  }
  if (state.held && state.held_since) {
    state.held_for_ms = Math.max(0, Date.now() - Date.parse(state.held_since));
    state.held_too_long = state.held_for_ms > limits.maxHoldMs;
    if (state.held_too_long) {
      state.message = `FreeSWITCH writer lock held by ${state.held_by || 'another program'} for ${Math.max(1, Math.round(state.held_for_ms / 60000))} min. ` +
        'If it does not end, restart that product\'s backend; the lock is then released by itself.';
    }
  }
  return state;
}
