/**
 * 0-G1 Stage C — gateway files 0640 with the FreeSWITCH group; FS-ENRS never changes folder
 * permissions or other files (audit F3, owner decision F8 option (a), conditions 1–5).
 * Real files in a temp folder; no FreeSWITCH, no database.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, chmodSync, symlinkSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const { writeGatewayFile, checkProfileFolder, GATEWAY_FILE_MODE } = await import('../../services/gatewayFileWriter.js');
const { fsConfig } = await import('../../config/fsConfig.js');
const { ENRS_GATEWAY_MARKER } = await import('../../services/fsServerService.js');

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const posix = (p) => p.replace(/\\/g, '/');
const XML = `<?xml version="1.0"?>\n<!--\n  ${ENRS_GATEWAY_MARKER} gw (generic_sip)\n-->\n<include><gateway name="gw"><param name="password" value="SECRET"/></gateway></include>\n`;
const snap = (p) => { const s = statSync(p); return { mode: s.mode & 0o7777, uid: s.uid, gid: s.gid, size: s.size, mtimeMs: s.mtimeMs }; };

let root, dir, savedGid, savedUmask;
beforeEach(() => {
  root = posix(mkdtempSync(path.join(tmpdir(), 'gwfile-')));
  dir = `${root}/external`;
  mkdirSync(dir, { mode: 0o2775 });
  chmodSync(dir, 0o2775);                       // the operator's step (F8 option (a)): group-write + setgid
  writeFileSync(`${dir}/example.xml`, '<include/>', { mode: 0o644 });   // a customer/stock file
  chmodSync(`${dir}/example.xml`, 0o644);
  savedGid = fsConfig.fsGid;
  savedUmask = process.umask();
});
afterEach(() => {
  fsConfig.fsGid = savedGid;
  process.umask(savedUmask);
  try { chmodSync(dir, 0o755); } catch { /* removed by a test */ }
  rmSync(root, { recursive: true, force: true });
});
afterAll(() => { fsConfig.fsGid = savedGid; });

const tmpLeft = () => readdirSync(dir).filter(n => n.endsWith('.tmp'));

describe('gateway file mode and group (F3, condition 3)', () => {
  it('writes 0640 even with a permissive umask, and leaves no temp file', async () => {
    process.umask(0);
    await writeGatewayFile(`${dir}/gw.xml`, XML);
    expect(snap(`${dir}/gw.xml`).mode).toBe(GATEWAY_FILE_MODE);
    expect(GATEWAY_FILE_MODE & 0o007).toBe(0);           // nothing for "other" users
    expect(readFileSync(`${dir}/gw.xml`, 'utf8')).toBe(XML);
    expect(tmpLeft()).toEqual([]);
  });

  it('FS_GID set: the file gets that group (non-root FreeSWITCH)', async () => {
    fsConfig.fsGid = process.getgid();
    await writeGatewayFile(`${dir}/gw.xml`, XML);
    const s = snap(`${dir}/gw.xml`);
    expect(s.gid).toBe(process.getgid());
    expect(s.mode).toBe(0o640);
  });

  it.skipIf(isRoot)('FS_GID set to a group the backend is not in: refused, nothing written, old file unchanged', async () => {
    await writeGatewayFile(`${dir}/gw.xml`, XML);
    const before = snap(`${dir}/gw.xml`);
    fsConfig.fsGid = 0;                                   // root's group — a normal user cannot assign it
    await expect(writeGatewayFile(`${dir}/gw.xml`, XML.replace('SECRET', 'NEW'))).rejects.toMatchObject({
      status: 409, httpBody: { code: 'FS_GROUP_NOT_APPLIED' } });
    expect(snap(`${dir}/gw.xml`)).toEqual(before);
    expect(readFileSync(`${dir}/gw.xml`, 'utf8')).toContain('SECRET');
    expect(tmpLeft()).toEqual([]);
  });

  it('an FS-ENRS file written by an older version as 0644 becomes 0640 on the next deploy', async () => {
    writeFileSync(`${dir}/gw.xml`, XML, { mode: 0o644 }); chmodSync(`${dir}/gw.xml`, 0o644);
    await writeGatewayFile(`${dir}/gw.xml`, XML);
    expect(snap(`${dir}/gw.xml`).mode).toBe(0o640);
  });
});

describe('FS-ENRS never changes folders or other files (conditions 1, 4, 5)', () => {
  it('a successful write leaves the folder and every other file exactly as they were', async () => {
    const folderBefore = snap(dir);
    const customerBefore = snap(`${dir}/example.xml`);
    fsConfig.fsGid = process.getgid();
    await writeGatewayFile(`${dir}/gw.xml`, XML);
    const { mtimeMs: _a, ...folderAfter } = snap(dir);   // the folder's mtime changes when a file is added
    const { mtimeMs: _b, ...folderBeforeNoTime } = folderBefore;
    expect(folderAfter).toMatchObject({ ...folderBeforeNoTime, size: folderAfter.size });
    expect(snap(`${dir}/example.xml`)).toEqual(customerBefore);
    expect(readdirSync(dir).sort()).toEqual(['example.xml', 'gw.xml']);
  });

  it('a customer file with the same name is never replaced or changed', async () => {
    const before = snap(`${dir}/example.xml`);
    await expect(writeGatewayFile(`${dir}/example.xml`, XML)).rejects.toMatchObject({
      status: 409, httpBody: { code: 'FILE_NOT_OURS' } });
    expect(snap(`${dir}/example.xml`)).toEqual(before);
    expect(readFileSync(`${dir}/example.xml`, 'utf8')).toBe('<include/>');
    expect(tmpLeft()).toEqual([]);
  });

  it('a link in place of the gateway file is not followed or replaced', async () => {
    symlinkSync(`${dir}/example.xml`, `${dir}/gw.xml`);
    await expect(writeGatewayFile(`${dir}/gw.xml`, XML)).rejects.toMatchObject({ httpBody: { code: 'FILE_NOT_OURS' } });
    expect(readFileSync(`${dir}/example.xml`, 'utf8')).toBe('<include/>');
  });
});

describe('profile folder preflight (conditions 2, 6)', () => {
  it('a missing folder is refused and not created', async () => {
    rmSync(dir, { recursive: true, force: true });
    await expect(writeGatewayFile(`${dir}/gw.xml`, XML)).rejects.toMatchObject({ httpBody: { code: 'PROFILE_FOLDER_MISSING' } });
    expect(existsSync(dir)).toBe(false);
  });

  it.skipIf(isRoot)('a folder FS-ENRS cannot write to is refused, and its permissions are not changed', async () => {
    chmodSync(dir, 0o555);
    await expect(writeGatewayFile(`${dir}/gw.xml`, XML)).rejects.toMatchObject({ httpBody: { code: 'PROFILE_FOLDER_NOT_READY' } });
    expect(snap(dir).mode).toBe(0o555);
    expect(existsSync(`${dir}/gw.xml`)).toBe(false);
  });

  it('a world-writable folder is refused, and its permissions are not changed', async () => {
    chmodSync(dir, 0o777);
    const err = await writeGatewayFile(`${dir}/gw.xml`, XML).catch(e => e);
    expect(err.httpBody.code).toBe('PROFILE_FOLDER_NOT_READY');
    expect(err.httpBody.error).toMatch(/every user/);
    expect(snap(dir).mode).toBe(0o777);
    expect(existsSync(`${dir}/gw.xml`)).toBe(false);
  });

  it('checkProfileFolder reports mode, group match and setgid without changing anything', async () => {
    fsConfig.fsGid = process.getgid();
    const before = snap(dir);
    const info = await checkProfileFolder(dir);
    expect(info).toMatchObject({ exists: true, ready: true, writable: true, setgid: true, world_writable: false,
      group_matches_fs_gid: true, mode: '02775' });
    expect(snap(dir)).toEqual(before);
  });
});
