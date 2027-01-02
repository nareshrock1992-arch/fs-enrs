/**
 * PR-E: tests that call the FreeSWITCH writers directly (managedFileWriter, AtomicWriter, …) run each test body inside a
 * FreeSWITCH writer-lock session, as every production caller does (deploy / removal / Config Center take the lock).
 * Outside a session the writers refuse with LockRequiredError (fsWriterLock.test.js proves that).
 * The lock module is imported lazily, so a test file's FS_* environment is set before config modules load.
 */
let lockModule = null;
const lock = async () => (lockModule ??= await import('../../services/fsWriterLock.js'));
const wrap = (fn) => fn && (async (...args) => (await lock()).withFsWriterLock('test', () => fn(...args)));

export function lockedIt(baseIt) {
  const it = (name, fn, opts) => baseIt(name, wrap(fn), opts);
  it.skipIf = (cond) => (name, fn, opts) => baseIt.skipIf(cond)(name, wrap(fn), opts);
  it.runIf = (cond) => (name, fn, opts) => baseIt.runIf(cond)(name, wrap(fn), opts);
  it.each = (table) => (name, fn, opts) => baseIt.each(table)(name, wrap(fn), opts);
  it.skip = baseIt.skip;
  it.todo = baseIt.todo;
  return it;
}
