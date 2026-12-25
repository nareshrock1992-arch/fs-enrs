/**
 * Writing one SIP gateway file safely — 0-G1 Stage C (audit F3, owner decision F8 option (a)).
 *
 * The file holds the trunk's SIP password, so it is written 0640: readable by its owner and by the
 * FreeSWITCH group only, never by other users on the host.
 *
 *   FS_GID set   (FreeSWITCH runs non-root) → the file's group is set to FS_GID. If that fails the
 *                deploy is refused: a file FreeSWITCH cannot read would look deployed but never load.
 *   FS_GID unset (FreeSWITCH runs as root, or as the backend's own user) → owner-only plus group.
 *
 * Owner conditions (F8, 2026-12-24) this module enforces:
 *   - FS-ENRS never changes ownership or permissions of a FreeSWITCH folder, and never recurses.
 *     The operator prepares the one profile folder (docs/GATEWAY_FILE_PERMISSIONS.md).
 *   - A folder that anyone on the host can write to (world-writable) is refused, not used.
 *   - An existing file that FS-ENRS did not write (no FS-ENRS marker) is never replaced or changed.
 *   - Only the one gateway file is touched: written to a private temp file in the same folder,
 *     permissions set, then renamed over the old FS-ENRS file in one step.
 *
 * Review fixes (1e55af8): the temp file's group and mode are set through its open handle (fchown /
 * fchmod), so a name swapped in the folder cannot redirect them to another file; the existing file is
 * checked through a no-follow handle with a size cap; an unreadable or protected same-named file is a
 * refusal, not a 500; leftover temp files from a crash are swept; a read-only mount is reported as such.
 */

import { promises as fs, constants as FS } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fsConfig } from '../config/fsConfig.js';
import { ENRS_GATEWAY_MARKER } from './fsServerService.js';
import { sameGatewayContent } from '../utils/gatewayXmlGenerator.js';
import { logger } from '../infrastructure/logger.js';

export const GATEWAY_FILE_MODE = 0o640;
export const MAX_EXISTING_FILE_BYTES = 1024 * 1024;     // a gateway file is a few hundred bytes
export const STALE_TEMP_MS = 10 * 60 * 1000;            // older than this: left behind by a crash
const GUIDE = 'See "Gateway file permissions" in the FS-ENRS operator guide.';
// Node on native Windows reports 0o666 for every folder; POSIX modes mean nothing there.
const POSIX_MODES = process.platform !== 'win32';
const NOFOLLOW = FS.O_NOFOLLOW ?? 0;
const NONBLOCK = FS.O_NONBLOCK ?? 0;

function refuse(code, message) {
  return Object.assign(new Error(message), { status: 409, httpBody: { error: message, code } });
}

/**
 * Read-only check of the profile folder (also shown to a Super Admin on GET /freeswitch-server).
 * Never changes anything.
 */
export async function checkProfileFolder(dir) {
  const fsGid = fsConfig.fsGid;
  let st;
  try {
    st = await fs.stat(dir);
  } catch (err) {
    return { path: dir, exists: false, ready: false,
      problem: err.code === 'ENOENT'
        ? 'The SIP profile folder does not exist, and FS-ENRS does not create it. Ask the server operator to check the FreeSWITCH installation.'
        : 'FS-ENRS cannot read the SIP profile folder. Ask the server operator to check its permissions.' };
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

  if (!info.is_folder) {
    info.problem = 'The SIP profile path is not a folder. Ask the server operator to check the FreeSWITCH installation.';
  } else if (info.world_writable) {
    info.problem = 'Every user on the server can change the SIP profile folder, so FS-ENRS will not use it. ' +
      'Ask the server operator to remove write access for other users on this one folder.';
  } else if (readOnlyMount) {
    info.problem = 'The SIP profile folder is mounted read-only for FS-ENRS. ' +
      'Ask the server operator to give FS-ENRS a read-write mount of this one folder.';
  } else if (!writable) {
    info.problem = 'FS-ENRS is not allowed to write into the SIP profile folder. ' +
      'Ask the server operator to give FS-ENRS write access to this one folder.';
  }
  info.ready = !info.problem;
  return info;
}

/**
 * Is the existing file at `filePath` one FS-ENRS wrote? 'ours' | 'not_ours' | 'unreadable' | 'gone'.
 * Checked through a handle that never follows a link, reads at most MAX_EXISTING_FILE_BYTES and
 * never blocks on a special file. When it is ours, its text is left in `seen.text` (D-1: the
 * deploy re-registers a gateway only when its file changed).
 */
async function existingFileOwner(filePath, lst, seen = {}) {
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
    if (!text.includes(ENRS_GATEWAY_MARKER)) return 'not_ours';
    seen.text = text;
    return 'ours';
  } catch {
    return 'unreadable';
  } finally {
    await fh.close().catch(() => {});
  }
}

// Audit F2: the scan's bound on work — the names at the top of the SIP profiles folder plus the
// *.xml files one folder down it inspects; more counts as "cannot be checked" (strict). A real
// server has a few dozen; an object so tests can lower it.
export const scanLimits = { maxEntries: 10000 };

const WORD_CHAR = /[a-z0-9_]/;
/**
 * Does the text hold a <gateway …> tag with name="NAME" (any attribute position, any case, single
 * or double quotes, at most 4096 characters into the tag)? One pass, linear in the text: the
 * earlier regular expression took seconds on crafted text (security review L4).
 */
export function definesGateway(text, name) {
  const lower = text.toLowerCase();
  const attr = new RegExp(`name\\s*=\\s*["']${name.toLowerCase()}["']`, 'y');
  let open = -1;                                    // just after the latest "<gateway" since the last ">"
  for (let i = 0; i < lower.length; i++) {
    const c = lower[i];
    if (c === '>') { open = -1; continue; }
    if (c === '<') {
      if (lower.startsWith('<gateway', i) && !WORD_CHAR.test(lower[i + 8] ?? '')) { open = i + 8; i += 7; }
      continue;
    }
    if (c === 'n' && open !== -1 && i - open <= 4096 && !WORD_CHAR.test(lower[i - 1] ?? '')) {
      attr.lastIndex = i;
      if (attr.test(lower)) return true;
    }
  }
  return false;
}

/**
 * D-1 / audit F2: does any other FreeSWITCH SIP profile file define a gateway with this name (a
 * customer's, a stock file, or one inside a profile file)? `dir` is the profile folder FS-ENRS
 * writes into (sip_profiles/external); the whole SIP profiles folder above it is checked, as
 * FreeSWITCH loads it: its *.xml files (the profile files, e.g. external.xml with gateways inside
 * <gateways>) and the *.xml files one folder down (external/*.xml, internal/*.xml, …).
 * Read-only. A regular file is read through a handle that never follows a link, at most
 * MAX_EXISTING_FILE_BYTES. Names starting with "." are not looked at (FreeSWITCH's *.xml include
 * does not load them; FS-ENRS temp files start with "."). Includes that point outside this folder
 * are not followed.
 * Returns 'defined' (a <gateway … name="NAME" …>, with the name in any attribute position),
 * 'unchecked' (only with `strict`: something that could hold a definition but cannot be checked
 * safely — a link, a special file, a file too large or unreadable, a folder that cannot be read,
 * too many entries), or false. `strict` is used when the gateway is running, so a deploy could
 * remove a gateway that is not ours; otherwise entries that cannot be checked are skipped (nothing
 * is removed then; they must not block every first deploy). `report.definedIn` gets the file that
 * defines the name; `report.unchecked` what could not be checked (strict: the entry that stopped
 * the scan) — for the caller's server log, so nothing is skipped silently.
 */
export async function otherFileDefinesGateway(dir, name, ownBase, { strict = true, report = {} } = {}) {
  // name: [A-Za-z0-9_-] only (gatewayNameAllowed)
  const root = path.posix.dirname(dir);
  const own = path.posix.join(dir, ownBase);
  const unchecked = report.unchecked ?? (report.unchecked = []);
  let inspected = 0;
  const tooMany = () => ++inspected > scanLimits.maxEntries;
  const list = async (d) => { try { return await fs.readdir(d); } catch { return null; } };
  // Recorded either way; strict: it stops the scan ('unchecked'), not strict: it is skipped.
  const cannotCheck = (p) => { unchecked.push(p); return strict; };
  const crowded = `${root} (more than ${scanLimits.maxEntries} entries)`;
  const found = (p) => { report.definedIn = p; return 'defined'; };

  // One *.xml entry: 'defined' | 'unchecked' | null.
  async function checkFile(p) {
    let lst;
    try { lst = await fs.lstat(p); } catch (err) { return err.code === 'ENOENT' ? null : 'unchecked'; }
    if (!lst.isFile() || lst.size > MAX_EXISTING_FILE_BYTES) return 'unchecked';     // link, folder, special, too big
    const seen = {};
    const r = await readBounded(p, seen);
    if (r === 'gone') return null;
    if (r !== 'read') return 'unchecked';
    return definesGateway(seen.text, name) ? 'defined' : null;
  }

  const top = await list(root);
  if (!top) return cannotCheck(root) ? 'unchecked' : false;
  for (const e of top) {
    if (e.startsWith('.')) continue;
    if (tooMany()) return cannotCheck(crowded) ? 'unchecked' : false;
    const p = path.posix.join(root, e);
    let lst;
    try { lst = await fs.lstat(p); } catch (err) { if (err.code === 'ENOENT') continue; if (cannotCheck(p)) return 'unchecked'; continue; }
    if (lst.isSymbolicLink()) { if (cannotCheck(p)) return 'unchecked'; continue; }   // a linked file or profile folder
    if (lst.isDirectory()) {
      const inner = await list(p);
      if (!inner) { if (cannotCheck(p)) return 'unchecked'; continue; }
      for (const f of inner) {
        if (f.startsWith('.') || !f.endsWith('.xml')) continue;
        const fp = path.posix.join(p, f);
        if (fp === own) continue;
        if (tooMany()) return cannotCheck(crowded) ? 'unchecked' : false;
        const r = await checkFile(fp);
        if (r === 'defined') return found(fp);
        if (r === 'unchecked' && cannotCheck(fp)) return r;
      }
      continue;
    }
    if (!e.endsWith('.xml')) continue;
    const r = await checkFile(p);
    if (r === 'defined') return found(p);
    if (r === 'unchecked' && cannotCheck(p)) return r;
  }
  return false;
}

/** Bounded, no-follow read of a regular file into seen.text: 'read' | 'too_big' | 'not_file' | 'gone' | 'unreadable'. */
async function readBounded(filePath, seen) {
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

// Temp names this module creates: .<gateway name>.xml.<pid>.<12 hex>.tmp (gateway names: [A-Za-z0-9_-]+).
const TEMP_NAME = /^\.[A-Za-z0-9_-]+\.xml\.\d+\.[0-9a-f]{12}\.tmp$/;

/**
 * Removes gateway temp files left by a crash — also of gateways renamed or deleted since: our exact
 * name pattern, our user, a regular file, older than STALE_TEMP_MS. Never a link, folder or other file.
 */
async function sweepStaleTemps(dir) {
  const pattern = TEMP_NAME;
  let names;
  try { names = await fs.readdir(dir); } catch { return; }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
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
 * Writes `xml` to `filePath` (a file directly inside the profile folder). Throws a 409 refusal
 * (with httpBody) when the folder is not ready or the target is not an FS-ENRS file.
 * Returns { filePath, changed, existed }: existed = an FS-ENRS file with this name was already
 * there; changed is false only when it had this content (apart from its "Generated:" time) —
 * it is still rewritten, so its mode and group are put right.
 * opts.requireExisting = { code, message }: refuse (writing nothing) unless an FS-ENRS file with
 * this name is already there (D-1: the deploy only replaces a running gateway that FS-ENRS wrote).
 */
export async function writeGatewayFile(filePath, xml, opts = {}) {
  const dir = path.posix.dirname(filePath);
  const base = path.posix.basename(filePath);
  const folder = await checkProfileFolder(dir);
  if (!folder.ready) {
    throw refuse(folder.exists ? 'PROFILE_FOLDER_NOT_READY' : 'PROFILE_FOLDER_MISSING', `${folder.problem} ${GUIDE}`);
  }

  // Never replace or change a file FS-ENRS did not write (same name as a customer's gateway).
  let existing = null;
  let owner = null;
  const seen = {};
  try { existing = await fs.lstat(filePath); } catch (err) { if (err.code !== 'ENOENT') owner = 'unreadable'; }
  if (existing || owner) {
    owner = owner || await existingFileOwner(filePath, existing, seen);
    if (owner === 'gone') existing = null;
    else if (owner === 'not_ours') {
      throw refuse('FILE_NOT_OURS',
        `A file named "${base}" already exists in the SIP profile folder and was not written by FS-ENRS. ` +
        'It was left unchanged. Delete this gateway and add it again with a different name, or ask the server operator about that file.');
    } else if (owner === 'unreadable') {
      throw refuse('FILE_NOT_OURS',
        `A file named "${base}" already exists in the SIP profile folder, and FS-ENRS cannot check who wrote it. ` +
        'It was left unchanged. Ask the server operator about that file, or delete this gateway and add it again with a different name.');
    }
  }

  if (opts.requireExisting && !existing) throw refuse(opts.requireExisting.code, opts.requireExisting.message);

  await sweepStaleTemps(dir);

  const tmp = path.posix.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let created = false;
  try {
    // 'wx' (O_CREAT|O_EXCL) + 0600: a brand-new private file; fails if anything (even a link) has that name.
    const fh = await fs.open(tmp, 'wx', 0o600);
    created = true;
    let stepError = null;
    try {
      await fh.writeFile(xml, 'utf8');
      if (fsConfig.fsGid != null) {
        const st = await fh.stat();
        try {
          await fh.chown(st.uid, fsConfig.fsGid);           // this open file only: keep owner, set the FreeSWITCH group
        } catch (err) {
          logger.warn({ module: 'gatewayFileWriter', gid: fsConfig.fsGid, err: err.code || err.message },
            'Cannot give a gateway file to the FreeSWITCH group');
          throw refuse('FS_GROUP_NOT_APPLIED',
            'FS-ENRS could not give the gateway file to the FreeSWITCH group, so FreeSWITCH would not be able to read it. ' +
            `Nothing was changed. Ask the server operator to add the FS-ENRS service to the FreeSWITCH group. ${GUIDE}`);
        }
      }
      await fh.chmod(GATEWAY_FILE_MODE);                   // explicit, independent of the process umask
    } catch (err) {
      stepError = err;
    }
    try { await fh.close(); } catch (err) { stepError = stepError || err; }   // the first error wins (keeps a 409)
    if (stepError) throw stepError;
    try {
      await fs.rename(tmp, filePath);
    } catch (err) {
      if (existing && (err.code === 'EPERM' || err.code === 'EACCES')) {
        throw refuse('FILE_NOT_REPLACEABLE',
          `An older gateway file named "${base}" exists, but FS-ENRS is not allowed to replace it. ` +
          `It was left unchanged. Ask the server operator to remove that file, then deploy again. ${GUIDE}`);
      }
      throw err;
    }
  } catch (err) {
    if (created) await fs.unlink(tmp).catch(() => {});
    throw err;
  }
  return { filePath, existed: Boolean(existing), changed: !(existing && seen.text != null && sameGatewayContent(seen.text, xml)) };
}

// ── D-2: the removal of a deleted gateway's file (FS-ENGINEERING/feature-briefs/0G1_D2_GATEWAY_CLEANUP_PLAN.md) ──
// Only external/<name>.xml and its own backups .<name>.xml.<ms>.<12 hex>.removed are read, moved or
// deleted; never a folder, never a link (AC13). FreeSWITCH loads external/*.xml without dotfiles, so a
// backup is never loaded.

/**
 * Today's existingFileOwner for one path, with the lstat done here: { state, text, lstat }.
 * state 'none' (nothing there) | 'ours' (regular file, ≤ 1 MB, FS-ENRS marker; text holds it) |
 * 'not_ours' (no marker, a link, special or too large) | 'unreadable'. Never follows a link.
 */
export async function inspectGatewayFile(filePath) {
  let lst;
  try { lst = await fs.lstat(filePath); } catch (err) { return { state: err.code === 'ENOENT' ? 'none' : 'unreadable' }; }
  const seen = {};
  const owner = await existingFileOwner(filePath, lst, seen);
  return { state: owner === 'gone' ? 'none' : owner, text: seen.text ?? null, lstat: lst };
}

const ownUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);
const sameEntry = (a, b) => Boolean(a && b && a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mtimeMs === b.mtimeMs);

/** Backup names of this gateway: .<name>.xml.<ms>.<12 hex>.removed (the name matched exactly). */
export function gatewayBackupPattern(name) {
  return new RegExp(`^\\.${name}\\.xml\\.(\\d+)\\.[0-9a-f]{12}\\.removed$`);   // name: [A-Za-z0-9_-] only
}

/**
 * This gateway's own backups in the folder of filePath, newest first: only regular files of this
 * process's user carrying the FS-ENRS marker count ({ path, ms, text }); anything else of that name
 * pattern is reported in `others` ({ path, ms }) and never touched.
 */
export async function findGatewayBackups(filePath, name) {
  const dir = path.posix.dirname(filePath);
  const re = gatewayBackupPattern(name);
  let names;
  try { names = await fs.readdir(dir); } catch { return { backups: [], others: [], unreadable: true }; }
  const backups = [];
  const others = [];
  const uid = ownUid();
  for (const n of names) {
    const m = re.exec(n);
    if (!m) continue;
    const p = path.posix.join(dir, n);
    const info = await inspectGatewayFile(p);
    if (info.state === 'none') continue;
    if (info.state !== 'ours' || (uid != null && info.lstat.uid !== uid)) { others.push({ path: p, ms: Number(m[1]) }); continue; }
    backups.push({ path: p, ms: Number(m[1]), text: info.text, lstat: info.lstat });
  }
  backups.sort((a, b) => b.ms - a.ms);
  return { backups, others, unreadable: false };
}

/**
 * Moves the checked gateway file aside to its backup name (same folder, same mode — no new folder,
 * F8). `checked` is the lstat taken when its content was checked: if the entry at the path is not
 * that one any more, nothing is moved ('changed'). atMs: the time in the backup name (the D-2 removal
 * passes the database clock). Returns { moved: true, backup, lstat } or
 * { moved: false, reason: 'changed' | 'error', code }.
 */
export async function moveGatewayFileAside(filePath, checked, atMs = Date.now()) {
  let now;
  try { now = await fs.lstat(filePath); } catch (err) { return { moved: false, reason: 'changed', code: err.code }; }
  if (!now.isFile() || !sameEntry(now, checked)) return { moved: false, reason: 'changed' };
  const backup = path.posix.join(path.posix.dirname(filePath),
    `.${path.posix.basename(filePath)}.${Math.trunc(atMs)}.${crypto.randomBytes(6).toString('hex')}.removed`);
  try {
    await fs.rename(filePath, backup);                   // the entry itself; never follows a link
  } catch (err) {
    return { moved: false, reason: 'error', code: err.code };
  }
  let lst = null;
  try { lst = await fs.lstat(backup); } catch { /* checked by the caller */ }
  return { moved: true, backup, lstat: lst };
}

/**
 * Puts a backup back at the gateway's path, never over another file: a hard link that fails when
 * anything is at the path, then the backup name is removed. Where hard links are not allowed, a
 * rename after an lstat that found nothing. Returns true when the file is back.
 */
export async function restoreGatewayFile(backup, filePath) {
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

/** Deletes one backup (it holds the SIP password; owner decision 2). Returns the error code or null. */
export async function deleteGatewayBackup(backup) {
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
