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
 */

import { promises as fs, constants as FS } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fsConfig } from '../config/fsConfig.js';
import { ENRS_GATEWAY_MARKER } from './fsServerService.js';

export const GATEWAY_FILE_MODE = 0o640;
const GUIDE = 'See "Gateway file permissions" in the FS-ENRS operator guide.';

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
      problem: err.code === 'ENOENT' ? 'The SIP profile folder does not exist.' : 'The SIP profile folder cannot be read.' };
  }
  const mode = st.mode & 0o7777;
  const info = {
    path: dir, exists: true, is_folder: st.isDirectory(),
    mode: `0${mode.toString(8)}`, uid: st.uid, gid: st.gid,
    group_matches_fs_gid: fsGid == null ? null : st.gid === fsGid,
    setgid: Boolean(mode & 0o2000), world_writable: Boolean(mode & 0o002),
    fs_gid: fsGid,
  };
  let writable = false;
  try { await fs.access(dir, FS.W_OK | FS.X_OK); writable = true; } catch { /* reported below */ }
  info.writable = writable;

  if (!info.is_folder) info.problem = 'The SIP profile path is not a folder.';
  else if (info.world_writable) info.problem = 'The SIP profile folder can be written by every user on the server. Remove the world-write permission.';
  else if (!writable) info.problem = 'FS-ENRS cannot write into the SIP profile folder. The operator must give the FreeSWITCH group write access to this one folder.';
  info.ready = !info.problem;
  return info;
}

/**
 * Writes `xml` to `filePath` (a file directly inside the profile folder). Throws a 409 refusal
 * (with httpBody) when the folder is not ready or the target is not an FS-ENRS file.
 */
export async function writeGatewayFile(filePath, xml) {
  const dir = path.posix.dirname(filePath);
  const folder = await checkProfileFolder(dir);
  if (!folder.ready) {
    throw refuse(folder.exists ? 'PROFILE_FOLDER_NOT_READY' : 'PROFILE_FOLDER_MISSING', `${folder.problem} ${GUIDE}`);
  }

  // Never replace or change a file FS-ENRS did not write (same name as a customer's gateway).
  let existing = null;
  try { existing = await fs.lstat(filePath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (existing) {
    const ours = existing.isFile() && (await fs.readFile(filePath, 'utf8')).includes(ENRS_GATEWAY_MARKER);
    if (!ours) {
      throw refuse('FILE_NOT_OURS',
        `A file named "${path.posix.basename(filePath)}" already exists in the SIP profile folder and was not written by FS-ENRS. ` +
        'It was left unchanged. Rename the gateway or ask the server owner about that file.');
    }
  }

  const tmp = path.posix.join(dir, `.${path.posix.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    // 'wx' + 0600: a brand-new private file — nobody else can read it while it is being prepared.
    await fs.writeFile(tmp, xml, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (fsConfig.fsGid != null) {
      const st = await fs.stat(tmp);
      try {
        await fs.chown(tmp, st.uid, fsConfig.fsGid);   // keep owner, set the FreeSWITCH group — this file only
      } catch (err) {
        throw refuse('FS_GROUP_NOT_APPLIED',
          `FS-ENRS could not give the gateway file to the FreeSWITCH group (FS_GID=${fsConfig.fsGid}): ${err.code || err.message}. ` +
          `The backend must be a member of that group. Nothing was changed. ${GUIDE}`);
      }
    }
    await fs.chmod(tmp, GATEWAY_FILE_MODE);              // explicit, independent of the process umask
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
  return filePath;
}
