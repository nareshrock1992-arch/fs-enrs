import { promises as fs } from 'fs';
import path from 'path';
import { classifyFile, isDialplanPath, readOnlyError } from '../ownership/ownership.js';
import { fenceMutation } from '../../../src/services/fsWriterLock.js';

/**
 * AtomicWriter — writes files using a tmp-then-rename strategy.
 *
 * Guarantees that no partial write is ever visible to readers:
 *  1. Write content to <target>.tmp.<timestamp>
 *  2. fsync the tmp file (flush to OS buffer)
 *  3. Atomically rename tmp → target
 *
 * On POSIX filesystems (Linux/macOS) rename(2) is atomic when src and dst
 * are on the same filesystem (always true here — both are in FS_CONF_DIR).
 *
 * The tmp file is cleaned up on error. If cleanup itself fails the error
 * is logged but does not mask the original error.
 *
 * D4-e (file permissions, owner decision 2026-12-25): the files hold secrets (ESL password, SIP passwords, PINs).
 *  - Rewriting an existing file keeps ITS owner, group and permission bits (mode & 0777: setuid / setgid / sticky
 *    are never copied; nothing is loosened or tightened; FreeSWITCH keeps reading it the way it did). Refused before
 *    the rename, file unchanged, when FreeSWITCH might no longer read it:
 *      group not kept and the file is not world-readable           → 409 FS_GROUP_NOT_APPLIED
 *      owner not kept (another user owned it) and the group has no read access → 409 FS_OWNER_NOT_KEPT
 *  - A new file is created 0640, with the FreeSWITCH group (FS_GID, set through setFileGroup) when configured —
 *    the 0-G1 gateway-file rule; failing to set that group refuses the write.
 *  - The temp file is private (0600, created exclusively) until its group and mode are set through its handle.
 *
 * PR-E: a write runs only inside the shared FreeSWITCH writer lock (DeploymentManager takes it); the rename is fenced
 * (fenceMutation in the same tick). Outside a lock session a write that passed the ownership check is refused.
 */
export const NEW_FILE_MODE = 0o640;

function refusal(code, message) {
  return Object.assign(new Error(message), { status: 409, statusCode: 409, code, httpBody: { error: message, code } });
}
const POSIX = process.platform !== 'win32';

export class AtomicWriter {

  #protectedDirs = [];
  #fileGroup = null;

  /** D4-e: the FreeSWITCH group id for NEW files (FS_GID), or null. */
  setFileGroup(gid) {
    this.#fileGroup = Number.isInteger(gid) && gid >= 0 ? gid : null;
  }

  /**
   * R1 T5 (second guard): directories whose files may only be written when FS-ENRS manages them (the dialplan
   * directory). Paths containing a "dialplan/" segment are always protected as well.
   * @param {string[]} dirs absolute directory paths
   */
  protectDirs(dirs) {
    this.#protectedDirs = (dirs || []).filter(Boolean).map((d) => path.resolve(d));
  }

  #isProtected(filePath) {
    const abs = path.resolve(filePath);
    return isDialplanPath(filePath) || this.#protectedDirs.some((d) => abs === d || abs.startsWith(d + path.sep));
  }

  /**
   * Refuse any write into a protected (dialplan) directory unless BOTH the current file (if any) and the new content
   * carry a valid FS-ENRS ownership marker. No option bypasses this.
   */
  async #assertManagedWrite(filePath, content) {
    if (!this.#isProtected(filePath)) return;
    let existing = null;
    try { existing = await fs.readFile(filePath, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (existing !== null) {
      const now = classifyFile(filePath, existing);
      if (!now.writable) throw readOnlyError(filePath, now);
    }
    const next = classifyFile(filePath, content);
    if (!next.writable) throw readOnlyError(filePath, { ...next, owner: next.owner });
  }

  /**
   * @param {string} filePath   — absolute path of the target file
   * @param {string} content    — UTF-8 string to write
   * @param {object} [options]
   * @param {number} [options.mode]  — mode of a NEW file (default 0640); an existing file keeps its own mode
   */
  async write(filePath, content, options = {}) {
    await this.#assertManagedWrite(filePath, content);
    fenceMutation();                                 // PR-E: LockRequiredError outside a writer-lock session
    const tmp  = `${filePath}.tmp.${Date.now()}.${process.pid}`;

    // Ensure the target directory exists.
    await fs.mkdir(path.dirname(filePath), { recursive: true });

    // D4-e: the existing file's mode and group are kept; a new file gets NEW_FILE_MODE (+ FS_GID).
    let existing = null;
    try {
      const st = await fs.stat(filePath);
      if (st.isFile()) existing = { mode: st.mode & 0o777, uid: st.uid, gid: st.gid };
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const mode  = existing ? existing.mode : (options.mode ?? NEW_FILE_MODE);
    const group = existing ? existing.gid : this.#fileGroup;

    const handle = await fs.open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
      if (POSIX) {
        const own = await handle.stat();
        const uid = existing ? existing.uid : own.uid;
        const gid = group ?? own.gid;
        if (own.uid !== uid || own.gid !== gid) {
          // This open temp file only (never a path): owner and group of the file it replaces.
          await handle.chown(uid, gid).catch(() => (own.gid !== gid ? handle.chown(own.uid, gid) : null)).catch(() => {});
        }
        const now = await handle.stat();
        if (now.gid !== gid && (!existing || !(existing.mode & 0o004))) {
          // Without the group, a non-world-readable file might no longer be readable by FreeSWITCH.
          throw refusal('FS_GROUP_NOT_APPLIED',
            `${path.basename(filePath)} could not be given its FreeSWITCH group (gid ${gid}), so it was not changed. ` +
            'Ask the server operator to add the FS-ENRS service to that group.');
        }
        if (existing && now.uid !== uid && !(mode & 0o040)) {
          // Owned by another user (e.g. freeswitch) and readable only by that owner: after the rewrite it would
          // belong to the backend user and FreeSWITCH could no longer read it.
          throw refusal('FS_OWNER_NOT_KEPT',
            `${path.basename(filePath)} belongs to another user (uid ${uid}) and only that user can read it; FS-ENRS cannot keep that owner, so it was not changed. ` +
            'Ask the server operator to give the FreeSWITCH group read access to the file (mode 0640).');
        }
        await handle.chmod(mode);                    // explicit, independent of the process umask
      }
    } catch (err) {
      await handle.close().catch(() => {});
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
    await handle.close();

    try {
      fenceMutation();                               // PR-E: same tick as the rename, no await in between
      await fs.rename(tmp, filePath);
    } catch (renameErr) {
      // Attempt to clean up the orphaned tmp file; log but don't mask.
      await fs.unlink(tmp).catch(e =>
        console.warn(`[AtomicWriter] Could not remove orphaned tmp file ${tmp}:`, e.message)
      );
      throw renameErr;
    }
  }
}

export const atomicWriter = new AtomicWriter();
