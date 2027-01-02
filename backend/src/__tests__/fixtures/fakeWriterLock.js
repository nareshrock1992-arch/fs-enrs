/**
 * PR-E test double of services/fsWriterLock.js for unit tests that drive FreeSWITCH waits with fake timers
 * (gatewayReload, gatewayRemoval): the real lock waits on a child process, which fake timers cannot advance.
 * Same API and the same session rules (AsyncLocalStorage; fenceMutation throws LockRequiredError outside a session,
 * LockLostError after fakeLock.lose()); no process, no file. Every step is recorded in fakeLock.events so the tests can
 * check the wiring (acquire before the write, reload inside the lock, release before the database update).
 * The real lock is tested with real processes in unit/fsWriterLock.test.js.
 *
 *   vi.mock('../../services/fsWriterLock.js', () => import('../fixtures/fakeWriterLock.js'));
 */
import { AsyncLocalStorage } from 'async_hooks';

export const fakeLock = { events: [], generation: 0, busy: null, lost: null };
export function resetFakeLock() { Object.assign(fakeLock, { events: [], generation: 0, busy: null, lost: null }); }

export const lockLimits = { waitMs: 45000, maxHoldMs: 120000, retryMinMs: 100, retryMaxMs: 400, startMs: 5000, releaseMs: 3000, probeMs: 2000 };
export const lockHooks = {};
export class LockLostError extends Error {
  constructor(reason) { super('FS-ENRS lost its hold on the FreeSWITCH writer lock during this change, so it stopped and changed nothing more. Check the result, then try again.'); this.name = 'LockLostError'; this.code = 'FS_WRITER_LOCK_LOST'; this.reason = reason; this.status = 409; this.httpBody = { error: this.message, code: this.code }; }
}
export class LockRequiredError extends Error {
  constructor() { super('FS-ENRS tried to change a FreeSWITCH file without holding the FreeSWITCH writer lock, so nothing was changed.'); this.name = 'LockRequiredError'; this.code = 'FS_WRITER_LOCK_REQUIRED'; this.status = 500; }
}

const als = new AsyncLocalStorage();

export async function acquireFsWriterLock(purpose, opts = {}) {
  if (fakeLock.busy) {
    fakeLock.events.push(`busy:${purpose}`);
    const message = fakeLock.busy;
    throw Object.assign(new Error(message), { name: 'FsWriterLockError', status: 409, code: 'FS_WRITER_LOCK_BUSY', httpBody: { error: message, code: 'FS_WRITER_LOCK_BUSY' }, waitMs: opts.limits?.waitMs });
  }
  const s = { purpose, generation: ++fakeLock.generation, released: false, lost: null };
  s.release = async () => { if (!s.released) { s.released = true; fakeLock.events.push(`release:${purpose}`); } };
  fakeLock.events.push(`acquire:${purpose}${opts.limits?.waitMs != null ? `:${opts.limits.waitMs}` : ''}`);
  return s;
}

export function assertHeld(s) {
  if (fakeLock.lost) s.lost = fakeLock.lost;
  if (s.lost) throw new LockLostError(s.lost);
  if (s.released) throw new LockLostError('released');
}

export function fenceMutation() {
  const s = als.getStore()?.session;
  if (!s) throw new LockRequiredError();
  assertHeld(s);
  fakeLock.events.push('fence');
}

export function currentFsWriterGeneration() {
  const s = als.getStore()?.session;
  return s && !s.released && !s.lost ? s.generation : null;
}

export async function withFsWriterLock(purpose, fn, opts = {}) {
  const store = als.getStore();
  if (store?.session && !store.session.released) { assertHeld(store.session); return fn(); }
  if (store?.session?.lost) throw new LockLostError(store.session.lost);
  if (store) { const mine = await acquireFsWriterLock(purpose, opts); store.session = mine; try { return await fn(); } finally { await mine.release(); } }
  return als.run({ session: null }, async () => {
    const own = als.getStore();
    own.session = await acquireFsWriterLock(purpose, opts);
    try { return await fn(); } finally { await own.session.release(); }
  });
}

export function withFsWriterScope(fn) {
  return als.run({ session: null }, async () => {
    try { return await fn(); } finally { await als.getStore().session?.release(); }
  });
}

export async function acquireInScope(purpose, opts = {}) {
  const store = als.getStore();
  if (!store) throw new LockRequiredError();
  const s = store.session;
  if (s && !s.released) { assertHeld(s); return s; }
  if (s?.lost) throw new LockLostError(s.lost);             // as the real one: a lost section never takes a new lock
  store.session = await acquireFsWriterLock(purpose, opts);
  return store.session;
}

export async function releaseInScope() { await als.getStore()?.session?.release(); }

export async function getWriterLockState() {
  return { protocol: 1, lock_dir: '/fake', fs_type: 'ext4', flock_available: true, problem: null, message: null, held: false,
    held_by: null, held_purpose: null, held_since: null, held_for_ms: null, held_too_long: false, own: null, shared_folder_mismatch: null };
}

export function readOwnerFile() { return null; }
export const PROTOCOL_VERSION = 1;
export const PRODUCT = 'fs-enrs';
