/**
 * Writing one FreeSWITCH file that FS-ENRS manages, safely — the 0-G1 gateway writer, generalised (0c, owner
 * decision C-D1, 2026-12-25). Used by the SIP gateway files (gatewayFileWriter.js, a thin wrapper with the
 * gateway wording) and by the IVR files enrs_ivr.xml and ivr_executor.lua (ivrFiles.js).
 *
 * What every caller gets (unchanged from 0-G1 Stage C and its review fixes, 1e55af8):
 *   - The folder is checked, never changed: FS-ENRS never changes ownership or permissions of a FreeSWITCH
 *     folder and never recurses. A folder anyone on the host can write to (world-writable) is refused.
 *   - An existing file is checked through a handle that never follows a link, reads at most
 *     MAX_EXISTING_FILE_BYTES and never blocks on a special file. Only a file the caller's judge() accepts
 *     is ever replaced; anything else is a refusal (409 with a plain-words httpBody), never a 500.
 *   - The new content goes to a private temp file in the same folder (O_CREAT|O_EXCL, 0600), its group
 *     (FS_GID, when the spec asks for it — failing that is a refusal) and mode are set through the open
 *     handle, then it is renamed over the target in one step. Temp files left by a crash are swept.
 *   - 0c: optionally the existing file is kept as a backup first (a hard link, so the target is never
 *     missing, not even for a moment; a private copy where links are not allowed), and the last write can be
 *     undone: restoreManagedFile() puts the backup back through the same temp → group → mode → rename steps.
 *
 * A spec describes one kind of file:
 *   { module, folderWords, guide, mode, setGroup, tempPattern, judge(text), sameContent(a, b),
 *     notOurs(base), unreadable(base), groupNotApplied(), notReplaceable(base), backupFailed(base) }
 * judge(text) → { ok: true, legacy?: boolean } | { ok: false, error }.
 */

import { promises as fs, constants as FS } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fsConfig } from '../config/fsConfig.js';
import { logger } from '../infrastructure/logger.js';

export const MAX_EXISTING_FILE_BYTES = 1024 * 1024;     // generated files are well below this
export const STALE_TEMP_MS = 10 * 60 * 1000;            // older than this: left behind by a crash
// Node on native Windows reports 0o666 for every folder; POSIX modes mean nothing there.
const POSIX_MODES = process.platform !== 'win32';
const NOFOLLOW = FS.O_NOFOLLOW ?? 0;
const NONBLOCK = FS.O_NONBLOCK ?? 0;

export function refuse(code, message) {
  return Object.assign(new Error(message), { status: 409, httpBody: { error: message, code } });
}

/**
 * Read-only check of the folder a managed file is written into. Never changes anything.
 * words: { missing, unreadable, notFolder, worldWritable, readOnly, notWritable } — the plain-words problems.
 */
export async function checkFolder(dir, words) {
  const fsGid = fsConfig.fsGid;
  let st;
  try {
    st = await fs.stat(dir);
  } catch (err) {
    return { path: dir, exists: false, ready: false, problem: err.code === 'ENOENT' ? words.missing : words.unreadable };
  }
  const mode = st.mode & 0o7777;
  const info = {
    path: dir, exists: true, is_folder: st.isDirectory(),
    mode: `0${mode.toString(8)}`, uid: st.uid, gid: st.gid,
    group_matches_fs_gid: fsGid == null ? null : st.gid === fsGid,
    setgid: Boolean(mode & 0o2000),
    world_writable: POSIX_MODES ? Boolean(mode & 0o002) : null,
    fs_gid: fsGid,
  };
  let writable = false;
  let readOnlyMount = false;
  try { await fs.access(dir, FS.W_OK | FS.X_OK); writable = true; } catch (err) { readOnlyMount = err.code === 'EROFS'; }
  info.writable = writable;
  info.read_only_mount = readOnlyMount;

  if (!info.is_folder) info.problem = words.notFolder;
  else if (info.world_writable) info.problem = words.worldWritable;
  else if (readOnlyMount) info.problem = words.readOnly;
  else if (!writable) info.problem = words.notWritable;
  info.ready = !info.problem;
  return info;
}

/** Bounded, no-follow read of a regular file into seen.text: 'read' | 'too_big' | 'not_file' | 'gone' | 'unreadable'. */
export async function readBounded(filePath, seen) {
  let fh;
  try {
    fh = await fs.open(filePath, FS.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (err) {
    if (err.code === 'ENOENT') return 'gone';
    if (err.code === 'ELOOP') return 'not_file';
    return 'unreadable';
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return 'not_file';
    if (st.size > MAX_EXISTING_FILE_BYTES) return 'too_big';
    const buf = Buffer.alloc(Math.min(st.size, MAX_EXISTING_FILE_BYTES) + 1);
    let total = 0;
    for (;;) {
      if (total === buf.length) return 'too_big';
      const { bytesRead } = await fh.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    seen.text = buf.subarray(0, total).toString('utf8');
    return 'read';
  } catch {
    return 'unreadable';
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Is the existing file at `filePath` one the caller may replace? 'ours' | 'not_ours' | 'unreadable' | 'gone'.
 * Bounded no-follow read (see readBounded). When ours, its text is left in `seen.text`; the judge's verdict
 * (also a refusal it chose) in `seen.judged`.
 */
async function existingFileOwner(filePath, lst, seen, judge) {
  if (!lst.isFile() || lst.size > MAX_EXISTING_FILE_BYTES) return 'not_ours';
  let fh;
  try {
    fh = await fs.open(filePath, FS.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (err) {
    if (err.code === 'ELOOP') return 'not_ours';            // swapped for a link after the lstat
    if (err.code === 'ENOENT') return 'gone';
    return 'unreadable';
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_EXISTING_FILE_BYTES) return 'not_ours';
    // Bounded read: never more than MAX + 1 bytes, even if the file grows after the size check.
    const buf = Buffer.alloc(Math.min(st.size, MAX_EXISTING_FILE_BYTES) + 1);
    let total = 0;
    for (;;) {
      if (total === buf.length) return 'not_ours';           // more than the cap (or grew past it): not ours
      const { bytesRead } = await fh.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const text = buf.subarray(0, total).toString('utf8');
    const verdict = judge(text);
    seen.judged = verdict;
    if (!verdict?.ok) return 'not_ours';
    seen.text = text;
    return 'ours';
  } catch {
    return 'unreadable';
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * existingFileOwner for one path, with the lstat done here: { state, text, lstat, judged }.
 * state 'none' | 'ours' | 'not_ours' | 'unreadable'. Never follows a link.
 */
export async function inspectFile(filePath, judge) {
  let lst;
  try { lst = await fs.lstat(filePath); } catch (err) { return { state: err.code === 'ENOENT' ? 'none' : 'unreadable' }; }
  const seen = {};
  const owner = await existingFileOwner(filePath, lst, seen, judge);
  return { state: owner === 'gone' ? 'none' : owner, text: seen.text ?? null, lstat: lst, judged: seen.judged ?? null };
}

const ownUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);
export const sameEntry = (a, b) => Boolean(a && b && a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mtimeMs === b.mtimeMs);
const sameInode = (a, b) => Boolean(a && b && a.ino === b.ino && a.dev === b.dev);

/**
 * Removes temp files left by a crash: the spec's exact name pattern, our user, a regular file, older than
 * STALE_TEMP_MS. Never a link, folder or other file.
 */
export async function sweepStaleTemps(dir, pattern) {
  let names;
  try { names = await fs.readdir(dir); } catch { return; }
  const myUid = ownUid();
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const p = path.posix.join(dir, name);
    try {
      const st = await fs.lstat(p);
      if (!st.isFile() || (myUid != null && st.uid !== myUid) || Date.now() - st.mtimeMs < STALE_TEMP_MS) continue;
      await fs.unlink(p);                                   // removes the entry only; never follows a link
    } catch { /* best effort */ }
  }
}

/**
 * Private temp file next to filePath → content → group (spec.setGroup && FS_GID) → mode → rename over
 * filePath. The temp file is removed on any failure. `existed`: something was at filePath (for the wording
 * of a refused rename).
 */
async function writeTempAndRename(filePath, content, spec, existed) {
  const dir = path.posix.dirname(filePath);
  const base = path.posix.basename(filePath);
  const tmp = path.posix.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let created = false;
  try {
    // 'wx' (O_CREAT|O_EXCL) + 0600: a brand-new private file; fails if anything (even a link) has that name.
    const fh = await fs.open(tmp, 'wx', 0o600);
    created = true;
    let stepError = null;
    try {
      await fh.writeFile(content, 'utf8');
      if (spec.setGroup && fsConfig.fsGid != null) {
        const st = await fh.stat();
        try {
          await fh.chown(st.uid, fsConfig.fsGid);           // this open file only: keep owner, set the FreeSWITCH group
        } catch (err) {
          logger.warn({ module: spec.module, gid: fsConfig.fsGid, err: err.code || err.message }, spec.groupLogMessage);
          throw spec.groupNotApplied();
        }
      }
      await fh.chmod(spec.mode);                           // explicit, independent of the process umask
    } catch (err) {
      stepError = err;
    }
    try { await fh.close(); } catch (err) { stepError = stepError || err; }   // the first error wins (keeps a 409)
    if (stepError) throw stepError;
    try {
      await fs.rename(tmp, filePath);
    } catch (err) {
      if (existed && (err.code === 'EPERM' || err.code === 'EACCES')) throw spec.notReplaceable(base);
      throw err;
    }
  } catch (err) {
    if (created) await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

/**
 * Keeps the checked existing file under `backupPath` (same folder): a hard link to the very file that was
 * checked (so the target path is never empty), or — where links are not allowed (any link error, e.g. EPERM
 * with fs.protected_hardlinks for a file of another user), the entry changed, or `copyText` is given — a
 * private 0600 copy of the checked text (or of copyText, e.g. with a secret taken out). Returns the backup
 * path; a refusal when neither works.
 */
async function keepBackup(filePath, checked, text, backupPath, spec, copyText = null) {
  if (copyText == null) {
    try {
      await fs.link(filePath, backupPath);
      const lst = await fs.lstat(backupPath);
      if (sameInode(lst, checked)) return backupPath;
      await fs.unlink(backupPath);                          // another file arrived after the check: copy what was checked
    } catch { /* copy below */ }
  }
  text = copyText ?? text;
  let fh = null;
  try {
    fh = await fs.open(backupPath, 'wx', 0o600);
    await fh.writeFile(text, 'utf8');
    await fh.chmod(0o600);
    await fh.close();
    return backupPath;
  } catch (err) {
    if (fh) { await fh.close().catch(() => {}); await fs.unlink(backupPath).catch(() => {}); }
    logger.warn({ module: spec.module, err: err.code || err.message }, 'Cannot keep a backup of a managed file');
    throw spec.backupFailed(path.posix.basename(filePath));
  }
}

/**
 * Writes `content` to `filePath`. Throws a 409 refusal (with httpBody) when the folder is not ready or the
 * existing file is not one the spec's judge accepts. Returns
 *   { filePath, existed, changed, legacy, backup, written }
 * existed: an accepted file was there; legacy: the judge accepted it as an older unmarked FS-ENRS file;
 * changed: false only when it had this content (spec.sameContent) — it is still rewritten (mode, group);
 * backup: the kept previous file (opts.backup) or null; written: lstat of the new file (for a restore).
 * opts.requireExisting = { code, message }: refuse (writing nothing) unless an accepted file is there.
 * opts.backup = { name(base, judged) → file name in the same folder, copy?(text, judged) → text | null }: keep
 * the existing file first; when copy() returns text, the backup is a private 0600 copy of that text (never a
 * link). A restore in the same run always uses the checked text in memory (result.previous), byte for byte.
 */
export async function writeManagedFile(filePath, content, spec, opts = {}) {
  const dir = path.posix.dirname(filePath);
  const base = path.posix.basename(filePath);
  const folder = await checkFolder(dir, spec.folderWords);
  if (!folder.ready) {
    throw refuse(folder.exists ? spec.folderNotReadyCode : spec.folderMissingCode, `${folder.problem} ${spec.guide}`.trim());
  }

  // Never replace or change a file the judge does not accept.
  let existing = null;
  let owner = null;
  const seen = {};
  try { existing = await fs.lstat(filePath); } catch (err) { if (err.code !== 'ENOENT') owner = 'unreadable'; }
  if (existing || owner) {
    owner = owner || await existingFileOwner(filePath, existing, seen, spec.judge);
    if (owner === 'gone') existing = null;
    else if (owner === 'not_ours') throw (seen.judged && !seen.judged.ok && seen.judged.error) || spec.notOurs(base);
    else if (owner === 'unreadable') throw spec.unreadable(base);
  }

  if (opts.requireExisting && !existing) throw refuse(opts.requireExisting.code, opts.requireExisting.message);

  await sweepStaleTemps(dir, spec.tempPattern);

  const backup = opts.backup && existing
    ? await keepBackup(filePath, existing, seen.text, path.posix.join(dir, opts.backup.name(base, seen.judged)), spec,
      opts.backup.copy?.(seen.text, seen.judged) ?? null)
    : null;

  try {
    await writeTempAndRename(filePath, content, spec, Boolean(existing));
  } catch (err) {
    if (backup) await fs.unlink(backup).catch(() => {});    // nothing changed: the backup is not needed
    throw err;
  }
  let written = null;
  try { written = await fs.lstat(filePath); } catch { /* checked by a restore */ }
  const result = {
    filePath,
    existed: Boolean(existing),
    changed: !(existing && seen.text != null && spec.sameContent(seen.text, content)),
    legacy: Boolean(seen.judged?.legacy),
    backup,
    written,
  };
  // The previous content as checked: what a restore in this run puts back. Not enumerable, so it never ends up
  // in a log, report or audit row (an earlier executor holds a key).
  return withPrevious(result, existing ? seen.text : null);
}

/**
 * Undoes one writeManagedFile result (0c: failed write of the second file, or a broken reload): when the file
 * at the path is still the one we wrote, the previous content (result.previous, the checked text — else the
 * backup file's) is put back through the same temp → group → mode → rename steps; with no previous file, the
 * new file is removed. The backup file itself is kept.
 * Returns { restored: true, how: 'backup' | 'removed' } or { restored: false, reason }.
 */
/** Attaches the in-memory previous content to a writer result (not enumerable: never serialised). */
export function withPrevious(result, previous) {
  return Object.defineProperty(result, 'previous', { value: previous, enumerable: false });
}

export async function restoreManagedFile(result, spec) {
  const { filePath, backup, written } = result;
  let now;
  try { now = await fs.lstat(filePath); } catch (err) { return { restored: false, reason: err.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
  // Same inode is not enough: a file deleted and re-created by someone else often gets the freed inode back
  // (ext4, CI runners). Size + mtime must also still be ours, as for the backup move (sameEntry).
  if (!now.isFile() || !sameEntry(now, written)) return { restored: false, reason: 'changed' };
  if (result.previous == null && !backup) {
    try { await fs.unlink(filePath); return { restored: true, how: 'removed' }; } catch (err) { return { restored: false, reason: err.code || 'error' }; }
  }
  const seen = {};
  if (result.previous != null) seen.text = result.previous;
  else {
    const r = await readBounded(backup, seen);
    if (r !== 'read') return { restored: false, reason: `backup ${r}` };
  }
  try {
    await writeTempAndRename(filePath, seen.text, spec, true);
    return { restored: true, how: 'backup' };
  } catch (err) {
    return { restored: false, reason: err.httpBody?.code || err.code || 'error' };
  }
}

/**
 * Keeps the newest `keep` backups of one file (names matching `pattern`, group 1 = the time in ms; regular
 * files of this process's user only) and deletes older ones. Never a link, folder or other user's file.
 */
export async function pruneBackups(dir, pattern, keep) {
  let names;
  try { names = await fs.readdir(dir); } catch { return []; }
  const uid = ownUid();
  const mine = [];
  for (const n of names) {
    const m = pattern.exec(n);
    if (!m) continue;
    const p = path.posix.join(dir, n);
    try {
      const st = await fs.lstat(p);
      if (st.isFile() && (uid == null || st.uid === uid)) mine.push({ p, ms: Number(m[1]) });
    } catch { /* gone */ }
  }
  mine.sort((a, b) => b.ms - a.ms);
  const removed = [];
  for (const { p } of mine.slice(keep)) {
    if (await deleteBackupFile(p) === null) removed.push(p);
  }
  return removed;
}

// ── Move aside / put back / delete (0-G1 D-2, generic) ─────────────────────────────────────────────────

/**
 * Moves the checked file aside to `backupPath` (same folder, same mode — no new folder). `checked` is the
 * lstat taken when its content was checked: if the entry at the path is not that one any more, nothing is
 * moved ('changed'). Returns { moved: true, backup, lstat } or { moved: false, reason: 'changed' | 'error', code }.
 */
export async function moveFileAside(filePath, checked, backupPath) {
  let now;
  try { now = await fs.lstat(filePath); } catch (err) { return { moved: false, reason: 'changed', code: err.code }; }
  if (!now.isFile() || !sameEntry(now, checked)) return { moved: false, reason: 'changed' };
  try {
    await fs.rename(filePath, backupPath);               // the entry itself; never follows a link
  } catch (err) {
    return { moved: false, reason: 'error', code: err.code };
  }
  let lst = null;
  try { lst = await fs.lstat(backupPath); } catch { /* checked by the caller */ }
  return { moved: true, backup: backupPath, lstat: lst };
}

/**
 * Puts a backup back at a path, never over another file: a hard link that fails when anything is at the
 * path, then the backup name is removed. Where hard links are not allowed, a rename after an lstat that
 * found nothing. Returns true when the file is back.
 */
export async function putBackNoReplace(backup, filePath) {
  try {
    await fs.link(backup, filePath);
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK'].includes(err.code)) return false;
    try { await fs.lstat(filePath); return false; } catch (e) { if (e.code !== 'ENOENT') return false; }
    try { await fs.rename(backup, filePath); return true; } catch { return false; }
  }
  await fs.unlink(backup).catch(() => {});              // the file is back; the second name only goes
  return true;
}

/** Deletes one backup file (regular file only). Returns the error code or null. */
export async function deleteBackupFile(backup) {
  try {
    const lst = await fs.lstat(backup);
    if (!lst.isFile()) return 'NOT_FILE';
    await fs.unlink(backup);                             // the entry only; never follows a link
    return null;
  } catch (err) {
    return err.code === 'ENOENT' ? null : (err.code || 'ERROR');
  }
}

/** Is anything (file, link, anything) at this path? true | false | null (cannot tell). */
export async function pathOccupied(filePath) {
  try { await fs.lstat(filePath); return true; } catch (err) { return err.code === 'ENOENT' ? false : null; }
}
