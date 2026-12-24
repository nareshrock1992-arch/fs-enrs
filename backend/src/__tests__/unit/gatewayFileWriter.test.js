/**
 * 0-G1 Stage C — gateway files 0640 with the FreeSWITCH group; FS-ENRS never changes folder
 * permissions or other files (audit F3, owner decision F8 option (a), conditions 1–5).
 * Real files in a temp folder; no FreeSWITCH, no database.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, chmodSync, symlinkSync, rmSync, existsSync, utimesSync, lutimesSync, promises as fsp } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const { writeGatewayFile, checkProfileFolder, otherFileDefinesGateway, GATEWAY_FILE_MODE, MAX_EXISTING_FILE_BYTES } = await import('../../services/gatewayFileWriter.js');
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
  vi.restoreAllMocks();
  fsConfig.fsGid = savedGid;
  process.umask(savedUmask);
  try { chmodSync(dir, 0o755); } catch { /* removed by a test */ }
  rmSync(root, { recursive: true, force: true });
});
afterAll(() => { fsConfig.fsGid = savedGid; });

const tmpLeft = () => readdirSync(dir).filter(n => n.endsWith('.tmp'));

describe('reports whether the content changed (D-1: re-register only an edited gateway)', () => {
  it('new file: changed; same content again: not changed but still rewritten 0640; new content: changed', async () => {
    expect(await writeGatewayFile(`${dir}/gw.xml`, XML)).toEqual({ filePath: `${dir}/gw.xml`, changed: true, existed: false });
    chmodSync(`${dir}/gw.xml`, 0o644);                    // an older, too-open copy
    expect((await writeGatewayFile(`${dir}/gw.xml`, XML)).changed).toBe(false);
    expect(snap(`${dir}/gw.xml`).mode).toBe(GATEWAY_FILE_MODE);
    expect((await writeGatewayFile(`${dir}/gw.xml`, XML.replace('SECRET', 'NEW'))).changed).toBe(true);
    expect(readFileSync(`${dir}/gw.xml`, 'utf8')).toContain('NEW');
  });

  it('requireExisting: refused and nothing written when no FS-ENRS file is there; allowed when one is', async () => {
    const need = { requireExisting: { code: 'GATEWAY_NAME_IN_USE', message: 'not ours' } };
    await expect(writeGatewayFile(`${dir}/gw.xml`, XML, need)).rejects.toMatchObject({ status: 409, httpBody: { code: 'GATEWAY_NAME_IN_USE' } });
    expect(existsSync(`${dir}/gw.xml`)).toBe(false);
    expect(tmpLeft()).toEqual([]);
    await writeGatewayFile(`${dir}/gw.xml`, XML);
    expect(await writeGatewayFile(`${dir}/gw.xml`, XML.replace('SECRET', 'NEW'), need)).toMatchObject({ existed: true, changed: true });
  });

  it('only the "Generated:" time differs: not changed (real generator output)', async () => {
    const { generateGatewayXml } = await import('../../utils/gatewayXmlGenerator.js');
    const gw = { name: 'gw', host: '10.0.0.1', port: 5060, username: 'u', password: 'p', register: true };
    const first = generateGatewayXml(gw);
    await writeGatewayFile(`${dir}/gw.xml`, first);
    const later = first.replace(/Generated: [^\n]*/, 'Generated: 2099-01-01T00:00:00.000Z');
    expect(later).not.toBe(first);
    expect((await writeGatewayFile(`${dir}/gw.xml`, later)).changed).toBe(false);
    expect((await writeGatewayFile(`${dir}/gw.xml`, generateGatewayXml({ ...gw, host: '10.0.0.2' }))).changed).toBe(true);
  });
});

describe('otherFileDefinesGateway (security SF-1): another file in the folder defines the name', () => {
  it('finds it in another *.xml file (any case, single or double quotes), never in our own file', async () => {
    writeFileSync(`${dir}/gw.xml`, XML);
    expect(await otherFileDefinesGateway(dir, 'gw', 'gw.xml')).toBe(false);
    writeFileSync(`${dir}/carrier.xml`, "<include>\n  <gateway  name='GW'>\n</gateway></include>");
    expect(await otherFileDefinesGateway(dir, 'gw', 'gw.xml')).toBe('defined');
    expect(await otherFileDefinesGateway(dir, 'gw2', 'gw2.xml')).toBe(false);   // a longer name is not a match
  });

  it('ignores non-xml, hidden and temp files; a link is "unchecked" when strict, skipped otherwise; read only (security SF-A)', async () => {
    writeFileSync(`${dir}/notes.txt`, '<gateway name="gw">');
    writeFileSync(`${dir}/.gw.xml.1.tmp`, '<gateway name="gw">');
    const before = snap(`${dir}/example.xml`);
    expect(await otherFileDefinesGateway(dir, 'gw', 'gw.xml')).toBe(false);
    if (!isRoot) {
      writeFileSync(`${root}/outside.xml`, '<gateway name="gw">');
      symlinkSync(`${root}/outside.xml`, `${dir}/link.xml`);
      expect(await otherFileDefinesGateway(dir, 'gw', 'gw.xml')).toBe('unchecked');   // FreeSWITCH would follow it
      expect(await otherFileDefinesGateway(dir, 'gw', 'gw.xml', { strict: false })).toBe(false);
      expect(readFileSync(`${root}/outside.xml`, 'utf8')).toBe('<gateway name="gw">');
    }
    expect(snap(`${dir}/example.xml`)).toEqual(before);
  });

  it('a file too large to check, or a folder that cannot be read, counts as "defined" (the safe side)', async () => {
    writeFileSync(`${dir}/big.xml`, 'x'.repeat(MAX_EXISTING_FILE_BYTES + 1));
    expect(await otherFileDefinesGateway(dir, 'gw', 'gw.xml')).toBe('unchecked');
    expect(await otherFileDefinesGateway(`${root}/missing`, 'gw', 'gw.xml')).toBe('unchecked');
  });

  it('not strict (the gateway is not running): a file that cannot be checked is skipped, a real match still counts', async () => {
    writeFileSync(`${dir}/big.xml`, 'x'.repeat(MAX_EXISTING_FILE_BYTES + 1));
    expect(await otherFileDefinesGateway(dir, 'gw', 'gw.xml', { strict: false })).toBe(false);
    expect(await otherFileDefinesGateway(`${root}/missing`, 'gw', 'gw.xml', { strict: false })).toBe(false);
    writeFileSync(`${dir}/carrier.xml`, '<gateway name="gw">');
    expect(await otherFileDefinesGateway(dir, 'gw', 'gw.xml', { strict: false })).toBe('defined');
  });
});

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
    expect(err.httpBody.error).toMatch(/every user/i);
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

describe('review fixes on 1e55af8', () => {
  it('group and mode are set through the open file, never by name (no path chown/chmod)', async () => {
    fsConfig.fsGid = process.getgid();
    const chown = vi.spyOn(fsp, 'chown');
    const chmod = vi.spyOn(fsp, 'chmod');
    await writeGatewayFile(`${dir}/gw.xml`, XML);
    expect(chown).not.toHaveBeenCalled();
    expect(chmod).not.toHaveBeenCalled();
    expect(snap(`${dir}/gw.xml`)).toMatchObject({ mode: 0o640, gid: process.getgid() });
  });

  it('a same-named file over the size limit is not read and not replaced', async () => {
    writeFileSync(`${dir}/big.xml`, ENRS_GATEWAY_MARKER + 'x'.repeat(MAX_EXISTING_FILE_BYTES));
    const before = snap(`${dir}/big.xml`);
    await expect(writeGatewayFile(`${dir}/big.xml`, XML)).rejects.toMatchObject({ httpBody: { code: 'FILE_NOT_OURS' } });
    expect(snap(`${dir}/big.xml`)).toEqual(before);
  });

  it.skipIf(isRoot)('a same-named file FS-ENRS cannot read is a clean refusal (not a server error), left unchanged', async () => {
    writeFileSync(`${dir}/locked.xml`, XML); chmodSync(`${dir}/locked.xml`, 0o000);
    const err = await writeGatewayFile(`${dir}/locked.xml`, XML).catch(e => e);
    expect(err).toMatchObject({ status: 409, httpBody: { code: 'FILE_NOT_OURS' } });
    expect(err.httpBody.error).toMatch(/cannot check who wrote it/);
    expect(snap(`${dir}/locked.xml`).mode).toBe(0o000);
    chmodSync(`${dir}/locked.xml`, 0o600);
    expect(tmpLeft()).toEqual([]);
  });

  it('an older FS-ENRS file FS-ENRS may not replace is a clean refusal; old file and folder unchanged, no temp left', async () => {
    await writeGatewayFile(`${dir}/gw.xml`, XML);
    const before = snap(`${dir}/gw.xml`);
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
    await expect(writeGatewayFile(`${dir}/gw.xml`, XML.replace('SECRET', 'NEW'))).rejects.toMatchObject({
      status: 409, httpBody: { code: 'FILE_NOT_REPLACEABLE' } });
    expect(snap(`${dir}/gw.xml`)).toEqual(before);
    expect(readFileSync(`${dir}/gw.xml`, 'utf8')).toContain('SECRET');
    expect(tmpLeft()).toEqual([]);
  });

  it('a read-only mount is reported as such, with the right fix', async () => {
    vi.spyOn(fsp, 'access').mockRejectedValueOnce(Object.assign(new Error('read-only file system'), { code: 'EROFS' }));
    const info = await checkProfileFolder(dir);
    expect(info).toMatchObject({ ready: false, writable: false, read_only_mount: true });
    expect(info.problem).toMatch(/mounted read-only/);
  });

  it.skipIf(isRoot)('the group refusal is in plain words: no setting names or error codes', async () => {
    fsConfig.fsGid = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = await writeGatewayFile(`${dir}/gw.xml`, XML).catch(e => e);
    expect(err.httpBody.code).toBe('FS_GROUP_NOT_APPLIED');
    expect(err.httpBody.error).not.toMatch(/FS_GID|EPERM|errno/);
    expect(err.httpBody.error).toMatch(/server operator/);
    expect(warn.mock.calls.join(' ')).toMatch(/EPERM/);   // the detail stays in the server log
  });

  it('every folder refusal says who must act', async () => {
    chmodSync(dir, 0o777);
    expect((await checkProfileFolder(dir)).problem).toMatch(/server operator/);
    chmodSync(dir, 0o2775);
    rmSync(dir, { recursive: true, force: true });
    expect((await checkProfileFolder(dir)).problem).toMatch(/server operator/);
  });

  it('old gateway temp files left by a crash are removed (also of other gateways); recent ones, links, folders and other names are kept', async () => {
    const old = `${dir}/.gw.xml.123.aaaaaaaaaaaa.tmp`;
    const recent = `${dir}/.gw.xml.124.bbbbbbbbbbbb.tmp`;
    const otherGw = `${dir}/.deleted_gw.xml.125.cccccccccccc.tmp`;
    const notOurs = `${dir}/.gw.xml.backup.tmp`;
    const link = `${dir}/.gw.xml.126.dddddddddddd.tmp`;
    const folder = `${dir}/.gw.xml.127.eeeeeeeeeeee.tmp`;
    for (const f of [old, recent, otherGw, notOurs]) writeFileSync(f, 'x', { mode: 0o600 });
    symlinkSync(`${dir}/example.xml`, link);
    mkdirSync(folder);
    const past = new Date(Date.now() - 60 * 60 * 1000);
    for (const f of [old, otherGw, notOurs, folder]) utimesSync(f, past, past);
    lutimesSync(link, past, past);                 // the link itself is old (not its target)
    await writeGatewayFile(`${dir}/gw.xml`, XML);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(otherGw)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(notOurs)).toBe(true);
    expect(existsSync(link)).toBe(true);
    expect(existsSync(folder)).toBe(true);
    expect(readFileSync(`${dir}/example.xml`, 'utf8')).toBe('<include/>');
  });

  it('the group and mode calls really go to the open file (FileHandle)', async () => {
    fsConfig.fsGid = process.getgid();
    const probe = await fsp.open(`${dir}/probe`, 'w'); const FH = Object.getPrototypeOf(probe); await probe.close();
    const chown = vi.spyOn(FH, 'chown');
    const chmod = vi.spyOn(FH, 'chmod');
    await writeGatewayFile(`${dir}/gw.xml`, XML);
    expect(chown).toHaveBeenCalledWith(expect.any(Number), process.getgid());
    expect(chmod).toHaveBeenCalledWith(0o640);
    rmSync(`${dir}/probe`);
  });

  it('if closing the temp file also fails, the first refusal is kept', async () => {
    fsConfig.fsGid = process.getgid();
    const probe = await fsp.open(`${dir}/probe`, 'w'); const FH = Object.getPrototypeOf(probe); await probe.close();
    rmSync(`${dir}/probe`);
    vi.spyOn(FH, 'chown').mockRejectedValueOnce(Object.assign(new Error('nope'), { code: 'EPERM' }));
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementationOnce(async (...args) => {   // the temp file's open
      const fh = await realOpen(...args);
      const realClose = fh.close.bind(fh);
      fh.close = async () => { await realClose(); throw new Error('close failed'); };
      return fh;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(writeGatewayFile(`${dir}/gw.xml`, XML)).rejects.toMatchObject({ status: 409, httpBody: { code: 'FS_GROUP_NOT_APPLIED' } });
    expect(tmpLeft()).toEqual([]);
    expect(existsSync(`${dir}/gw.xml`)).toBe(false);
  });

  it('a same-named file that grows past the limit after the size check is not read in full and not replaced', async () => {
    writeFileSync(`${dir}/grow.xml`, 'x'.repeat(MAX_EXISTING_FILE_BYTES) + ENRS_GATEWAY_MARKER);   // marker beyond the cap
    const before = snap(`${dir}/grow.xml`);
    const small = (st) => Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: 10 });   // the size seen at check time
    const realLstat = fsp.lstat.bind(fsp);
    vi.spyOn(fsp, 'lstat').mockImplementationOnce(async (p) => small(await realLstat(p)));
    const probe = await fsp.open(`${dir}/probe`, 'w'); const FH = Object.getPrototypeOf(probe); await probe.close(); rmSync(`${dir}/probe`);
    const realStat = FH.stat;
    vi.spyOn(FH, 'stat').mockImplementationOnce(async function () { return small(await realStat.call(this)); });
    await expect(writeGatewayFile(`${dir}/grow.xml`, XML)).rejects.toMatchObject({ httpBody: { code: 'FILE_NOT_OURS' } });
    expect(snap(`${dir}/grow.xml`)).toEqual(before);
  });
});
