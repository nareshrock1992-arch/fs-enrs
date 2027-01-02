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
 *
 * 0c (owner decision C-D1, 2026-12-25): the writing itself now lives in managedFileWriter.js, shared with the
 * IVR files. This module is the gateway wrapper: the gateway wording, the FS-ENRS gateway marker check, the
 * gateway temp-name pattern and the D-2 backup names. Behaviour and exports are unchanged.
 */

import { promises as fs } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { ENRS_GATEWAY_MARKER } from './fsServerService.js';
import { sameGatewayContent } from '../utils/gatewayXmlGenerator.js';
import {
  refuse, checkFolder, readBounded, inspectFile, writeManagedFile, moveFileAside, putBackNoReplace,
  deleteBackupFile, pathOccupied as occupied, MAX_EXISTING_FILE_BYTES as MAX_BYTES, STALE_TEMP_MS as STALE_MS,
  ownXmlProblem, isFsEnrsRestorablePath,
} from './managedFileWriter.js';
import { logger } from '../infrastructure/logger.js';
import { fenceMutation } from './fsWriterLock.js';

export const GATEWAY_FILE_MODE = 0o640;
export const MAX_EXISTING_FILE_BYTES = MAX_BYTES;       // a gateway file is a few hundred bytes
export const STALE_TEMP_MS = STALE_MS;                  // older than this: left behind by a crash
const GUIDE = 'See "Gateway file permissions" in the FS-ENRS operator guide.';

const PROFILE_FOLDER_WORDS = Object.freeze({
  missing: 'The SIP profile folder does not exist, and FS-ENRS does not create it. Ask the server operator to check the FreeSWITCH installation.',
  unreadable: 'FS-ENRS cannot read the SIP profile folder. Ask the server operator to check its permissions.',
  notFolder: 'The SIP profile path is not a folder. Ask the server operator to check the FreeSWITCH installation.',
  worldWritable: 'Every user on the server can change the SIP profile folder, so FS-ENRS will not use it. ' +
    'Ask the server operator to remove write access for other users on this one folder.',
  readOnly: 'The SIP profile folder is mounted read-only for FS-ENRS. ' +
    'Ask the server operator to give FS-ENRS a read-write mount of this one folder.',
  notWritable: 'FS-ENRS is not allowed to write into the SIP profile folder. ' +
    'Ask the server operator to give FS-ENRS write access to this one folder.',
});

const markerJudge = (text) => (text.includes(ENRS_GATEWAY_MARKER) ? { ok: true } : { ok: false });

// Temp names this module creates: .<gateway name>.xml.<pid>.<12 hex>.tmp (gateway names: [A-Za-z0-9_-]+).
const TEMP_NAME = /^\.[A-Za-z0-9_-]+\.xml\.\d+\.[0-9a-f]{12}\.tmp$/;

const GATEWAY_SPEC = Object.freeze({
  module: 'gatewayFileWriter',
  folderWords: PROFILE_FOLDER_WORDS,
  folderNotReadyCode: 'PROFILE_FOLDER_NOT_READY',
  folderMissingCode: 'PROFILE_FOLDER_MISSING',
  guide: GUIDE,
  mode: GATEWAY_FILE_MODE,
  setGroup: true,
  tempPattern: TEMP_NAME,
  judge: markerJudge,
  // PR-E §5.6: a gateway file FreeSWITCH could not read is never renamed into place.
  validate: (xml) => (ownXmlProblem(xml) ? refuse('GATEWAY_FILE_INVALID',
    'FS-ENRS generated a gateway file that FreeSWITCH could not read, so nothing was written. Check the gateway settings and try again.') : null),
  sameContent: sameGatewayContent,
  groupLogMessage: 'Cannot give a gateway file to the FreeSWITCH group',
  notOurs: (base) => refuse('FILE_NOT_OURS',
    `A file named "${base}" already exists in the SIP profile folder and was not written by FS-ENRS. ` +
    'It was left unchanged. Delete this gateway and add it again with a different name, or ask the server operator about that file.'),
  unreadable: (base) => refuse('FILE_NOT_OURS',
    `A file named "${base}" already exists in the SIP profile folder, and FS-ENRS cannot check who wrote it. ` +
    'It was left unchanged. Ask the server operator about that file, or delete this gateway and add it again with a different name.'),
  groupNotApplied: () => refuse('FS_GROUP_NOT_APPLIED',
    'FS-ENRS could not give the gateway file to the FreeSWITCH group, so FreeSWITCH would not be able to read it. ' +
    `Nothing was changed. Ask the server operator to add the FS-ENRS service to the FreeSWITCH group. ${GUIDE}`),
  notReplaceable: (base) => refuse('FILE_NOT_REPLACEABLE',
    `An older gateway file named "${base}" exists, but FS-ENRS is not allowed to replace it. ` +
    `It was left unchanged. Ask the server operator to remove that file, then deploy again. ${GUIDE}`),
  backupFailed: (base) => refuse('BACKUP_FAILED', `FS-ENRS could not keep a copy of "${base}", so it was left unchanged.`),
});

/**
 * Read-only check of the profile folder (also shown to a Super Admin on GET /freeswitch-server).
 * Never changes anything.
 */
export function checkProfileFolder(dir) {
  return checkFolder(dir, PROFILE_FOLDER_WORDS);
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
  const r = await writeManagedFile(filePath, xml, GATEWAY_SPEC, { requireExisting: opts.requireExisting });
  return { filePath: r.filePath, existed: r.existed, changed: r.changed };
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
  const { state, text, lstat } = await inspectFile(filePath, markerJudge);
  return lstat ? { state, text, lstat } : { state };
}

const ownUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);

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
export function moveGatewayFileAside(filePath, checked, atMs = Date.now()) {
  const backup = path.posix.join(path.posix.dirname(filePath),
    `.${path.posix.basename(filePath)}.${Math.trunc(atMs)}.${crypto.randomBytes(6).toString('hex')}.removed`);
  return moveFileAside(filePath, checked, backup);
}

/**
 * Puts a backup back at the gateway's path, never over another file: a hard link that fails when
 * anything is at the path, then the backup name is removed. Where hard links are not allowed, a
 * rename after an lstat that found nothing. Returns true when the file is back.
 */
export async function restoreGatewayFile(backup, filePath, { movedEntry = null } = {}) {
  // PR-E §6: only a gateway file path FS-ENRS manages; only from a backup that carries the FS-ENRS marker and belongs
  // to this process's user — or (movedEntry) the very entry this section just moved aside, whatever it holds: a file
  // that turned out not to be the checked one is put back as it was (review fix: the "swapped file" branch).
  fenceMutation();                                          // only inside a writer-lock session (throws)
  const info = await inspectGatewayFile(backup);
  const uid = ownUid();
  const theMovedEntry = Boolean(movedEntry && info.lstat?.isFile() && info.lstat.ino === movedEntry.ino && info.lstat.dev === movedEntry.dev);
  const ownBackup = info.state === 'ours' && (uid == null || info.lstat?.uid === uid);
  const allowed = isFsEnrsRestorablePath(filePath) && (theMovedEntry || ownBackup);
  if (!allowed) {
    logger.warn({ module: 'gatewayFileWriter', file: path.posix.basename(filePath), backup: info.state, moved: Boolean(movedEntry) },
      'Gateway file not put back: not a managed path, not an FS-ENRS backup of this user, or not the entry moved aside');
    return false;
  }
  return putBackNoReplace(backup, filePath);
}

/** Deletes one backup (it holds the SIP password; owner decision 2). Returns the error code or null. */
export function deleteGatewayBackup(backup) {
  return deleteBackupFile(backup);
}

/** Is anything (file, link, anything) at this path? true | false | null (cannot tell). */
export function pathOccupied(filePath) {
  return occupied(filePath);
}
