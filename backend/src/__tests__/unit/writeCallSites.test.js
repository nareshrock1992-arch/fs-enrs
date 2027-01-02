// R1 T5 (review §10.3): every file-write call site in backend/src and backend/platform is on a reviewed list.
// A new write path (e.g. one that could touch FreeSWITCH dialplan files) makes this test fail until it is reviewed.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// Checkpoint 2026-11-29 (P6): also rm/cp/truncate/link/utimes/writev and open() with a write flag.
const WRITE_CALL = /\b(writeFile|writeFileSync|appendFile|appendFileSync|rename|renameSync|copyFile|copyFileSync|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|cp|cpSync|truncate|truncateSync|symlink|symlinkSync|link|linkSync|utimes|createWriteStream|chmod|chown|writev)\(|\bopen\([^)]*['"](w|a|r\+)/;
// Shell commands (child_process). Regex .exec() calls are not shell commands and are excluded.
const EXEC_CALL = /(?<!\.)\b(exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\(/;
// ESL commands that run programs or scripts on the FreeSWITCH host (they could write files there).
// (a command string starting with one of these words; "system command" as plain UI text is not a command)
const ESL_WRITE = /['"`](system|bg_system|luarun|lua|jsrun|perlrun|pyrun|expand system) (?!command)/;

// Reviewed 2026-11-29: read-only status commands only.
const REVIEWED_EXEC = {
  'src/config/fsConfig.js': 1,              // fs_cli -x <status command>
  'src/services/diagnosticsService.js': 3,  // curl --version; id -u / id -g freeswitch
  // PR-E1 (2027-01-02): the shared FreeSWITCH writer lock. Fixed argument lists, no shell for the outer command, no
  // input: flock -x -n <lock file> sh -c 'echo LOCKED; exec cat >/dev/null' (the holder) and flock -s -n <lock file> true
  // (the health probe). The lock file path comes from FS_WRITER_LOCK_DIR / FS_CONF_DIR only.
  'src/services/fsWriterLock.js': 2,
};

// Reviewed 2026-11-28 (R1). Count = lines with a write call. What each writes:
const REVIEWED = {
  'platform/configuration/deploy/AtomicWriter.js': 8,     // guarded writer (managed dialplan files only; other config)
                                                           // + D4 (2026-12-25): temp opened 'wx' 0600, chown of the open temp (handle, never a path) to the existing file's owner + group / FS_GID (review round 1: owner kept too), chmod of the temp to the existing mode & 0777 (new: 0640) before the rename
  'platform/configuration/deploy/BackupManager.js': 4,     // backups in PLATFORM_DATA_DIR
                                                           // + D4 (2026-12-25): backup opened 'wx' 0600 + chmod; chmod 0700 of its own backup folders
  'platform/health/PlatformHealthChecker.js': 1,           // backup-volume sentinel in PLATFORM_DATA_DIR
  'src/controllers/deploymentController.js': 2,            // IVR audio copy into the sounds dir
  'src/controllers/mediaLibraryController.js': 3,          // media library audio
  'src/services/campaignEngine.js': 2,                     // TTS audio cache
  // src/services/diagnosticsService.js: 0 since PR-E review — disable-legacy-extension (guarded, W4) now writes through
  // managedFileWriter.replaceFileContent (temp + fsync + fenced rename) under the writer lock.
  // PR-E1 (2027-01-02): only its own small files in the lock folder: the fence / owner temp → rename over
  // .fs-writer.fence / .fs-writer.owner.json, unlink of its own failed temp, sweep of its own stale temps (own uid, > 10 min).
  // (Also openSync O_CREAT|O_EXCL of the lock file 0660 when missing; the lock file is never deleted.)
  'src/services/fsWriterLock.js': 3,
  // 0c (C-D1, 2026-12-25): the 0-G1 gateway writer generalised; gatewayFileWriter.js (0 now) and the IVR pipeline
  // (deploymentEngine.js, was 7; ivrFiles.js) write only through it. Files: sip_profiles/external/<gateway>.xml,
  // <dialplan target>/enrs_ivr.xml, <scripts>/ivr_executor.lua and their own temp / backup names.
  'src/services/managedFileWriter.js': 20,                 // open private temp 'wx', write, fchown to FS_GID, fchmod (via the handle), rename, unlink own temp, sweep own stale temps (W6; 0-G1 Stage C, reviewed 2026-12-24)
                                                           // + D-2 (reviewed 2026-12-25, security): rename the checked gateway file aside to its own .<name>.xml.<ms>.<hex>.removed backup, put it back (link that fails on any existing entry, rename fallback, unlink of the second name), unlink its own backup after the release
                                                           // + 0c: hard-link backup of the checked file (.<name>.<ms>.<hex>[.legacy].bak; 'wx' 0600 copy where links fail), unlink of that backup when nothing was written, restore (temp → rename; unlink of a new file that had no predecessor), pruning of own old .bak backups
  'src/services/mediaDependencyService.js': 3,             // media quarantine moves
  'src/services/piperClient.js': 1,                        // TTS audio
  'src/utils/luaGenerator.js': 1,                          // W0 PR-A (2026-12-28): generated Lua (not the backend) writes a request body carrying a PIN to its own os.tmpname() file (mkstemp 0600), sent with curl --data-binary @file and removed at once
};

// Reviewed ESL commands that run code on the FreeSWITCH host. Count = lines.
const REVIEWED_ESL = {
  // 0c (C-D2, 2026-12-25): fixed inline Lua that only reports whether FS_INTERNAL_KEY is set ("yes"/"no");
  // no input, no file access, the key itself never leaves FreeSWITCH.
  'src/services/ivrFiles.js': 1,
};

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (name === 'node_modules' || name === '__tests__') continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

describe('file-write call sites', () => {
  it('match the reviewed list exactly', () => {
    const found = {};
    for (const root of ['src', 'platform']) {
      for (const file of walk(path.join(BACKEND, root))) {
        const n = readFileSync(file, 'utf8').split('\n').filter((l) => WRITE_CALL.test(l)).length;
        if (n) found[path.relative(BACKEND, file).replace(/\\/g, '/')] = n;
      }
    }
    expect(found).toEqual(REVIEWED);
  });

  const scan = (re) => {
    const found = {};
    for (const root of ['src', 'platform']) {
      for (const file of walk(path.join(BACKEND, root))) {
        const n = readFileSync(file, 'utf8').split('\n').filter((l) => re.test(l) && !/^\s*(\/\/|\*)/.test(l)).length;
        if (n) found[path.relative(BACKEND, file).replace(/\\/g, '/')] = n;
      }
    }
    return found;
  };

  it('shell commands match the reviewed list exactly', () => {
    expect(scan(EXEC_CALL)).toEqual(REVIEWED_EXEC);
  });

  it('no ESL command runs a program or script on the FreeSWITCH host (except the reviewed list)', () => {
    expect(scan(ESL_WRITE)).toEqual(REVIEWED_ESL);
  });

  it('the one reviewed inline Lua is exactly the fixed key-presence check (no input, prints only yes/no)', async () => {
    const { INTERNAL_KEY_CHECK } = await import('../../services/ivrFiles.js');
    expect(INTERNAL_KEY_CHECK).toBe('lua ~stream:write(((os.getenv("FS_INTERNAL_KEY") or "") ~= "") and "yes" or "no")');
  });
});
