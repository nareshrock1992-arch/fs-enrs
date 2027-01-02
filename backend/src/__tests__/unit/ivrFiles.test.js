/**
 * 0c: the IVR files on the shared managed-file writer — ownership marker, legacy takeover rule, refusals
 * (foreign, unrecognised, drift), backups, mode and group, temp clean-up, restore, the FreeSWITCH key check.
 * Real files in a temp folder; FreeSWITCH (ESL) mocked; no database.
 */
import { describe, it as baseIt, expect, beforeEach, afterEach, vi } from 'vitest';
import { lockedIt } from '../fixtures/writerLockSession.js';
// PR-E: each test runs inside a FreeSWITCH writer-lock session, as the production callers do.
const it = lockedIt(baseIt);
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, chmodSync, symlinkSync, rmSync, existsSync, utimesSync, promises as fsp } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const esl = { answer: 'yes', throws: null, calls: [] };
vi.mock('../../services/eslService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  eslCommand: vi.fn(async (cmd) => {
    esl.calls.push(cmd);
    if (esl.throws) throw new Error(esl.throws);
    return esl.answer;
  }),
}));

const ivr = await import('../../services/ivrFiles.js');
const { generateIvrExecutorLua } = await import('../../utils/luaGenerator.js');
const { generateDialplanXml } = await import('../../utils/xmlGenerator.js');
const { classifyFile, OWNER, parseMarker } = await import('../../../platform/configuration/ownership/ownership.js');
const { fsConfig } = await import('../../config/fsConfig.js');
const { logger } = await import('../../infrastructure/logger.js');
const { STALE_TEMP_MS } = await import('../../services/managedFileWriter.js');

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const posix = (p) => p.replace(/\\/g, '/');
const mode = (p) => statSync(p).mode & 0o7777;
const BINDINGS = [{ number: '2222', flow_uuid: '11111111-1111-4111-8111-111111111111', flow_name: 'Main', version_number: 2 }];
const XML = generateDialplanXml(BINDINGS, { nested: true });
const LUA = generateIvrExecutorLua({ apiBase: 'http://127.0.0.1:4100' });
// What the earlier pipeline wrote: the same generator, with the key embedded (an obviously fake one here).
const LEGACY_LUA = LUA.replace(ivr.ENV_KEY_LINE, 'local API_KEY      = "fake-legacy-key"');

let root, dialplan, scripts, xmlPath, luaPath, savedGid, savedDirs;
beforeEach(() => {
  root = posix(mkdtempSync(path.join(tmpdir(), 'ivrfiles-')));
  dialplan = `${root}/dialplan/default`; scripts = `${root}/scripts`;
  mkdirSync(dialplan, { recursive: true }); mkdirSync(scripts);
  chmodSync(dialplan, 0o755); chmodSync(scripts, 0o755);
  xmlPath = `${dialplan}/enrs_ivr.xml`; luaPath = `${scripts}/ivr_executor.lua`;
  savedGid = fsConfig.fsGid;
  // PR-E: a restore may only write below the configured FreeSWITCH folders; this test's folders are those.
  savedDirs = { dialplanDir: fsConfig.dialplanDir, scriptDir: fsConfig.scriptDir };
  Object.assign(fsConfig, { dialplanDir: `${root}/dialplan`, scriptDir: scripts });
  esl.answer = 'yes'; esl.throws = null; esl.calls = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  fsConfig.fsGid = savedGid;
  Object.assign(fsConfig, savedDirs);
  try { chmodSync(dialplan, 0o755); chmodSync(scripts, 0o755); } catch { /* removed by a test */ }
  rmSync(root, { recursive: true, force: true });
});
const names = (d) => readdirSync(d).sort();
const backups = (d, base) => names(d).filter(n => n.startsWith(`.${base}.`) && n.endsWith('.bak'));

// The lab file is LF (stored LF in git); a Windows checkout turns it into CRLF, which no server ever had. Read it as the
// server holds it, so the test does not depend on the checkout. (CRLF recognition of a legacy file is tested below.)
const LAB_XML = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/ivr/lab-enrs_ivr-2026-12-25.xml'), 'utf8').replace(/\r\n/g, '\n');
// The lab executor (2026-12-25): the 5 header lines, one API_BASE and one API_KEY line (key not copied).
const LAB_LUA_SHAPE = LEGACY_LUA.replace(/^local API_KEY {6}= ".*$/m, 'local API_KEY      = "<not copied>"');

describe('legacy recognition (C-D3): exactly what an earlier FS-ENRS generator wrote', () => {
  it('accepts the lab\'s real enrs_ivr.xml (nested, 4 flows: 1222, 1234, 2222, 2299) and the lab executor shape', () => {
    expect(LAB_XML).toContain('Flow count:  4');
    expect(ivr.isLegacyIvrDialplan(LAB_XML)).toBe(true);
    expect(ivr.isLegacyIvrDialplan(LAB_XML.replace('Flow count:  4', 'Flow count:  3'))).toBe(false);
    expect(ivr.isLegacyIvrExecutor(LAB_LUA_SHAPE)).toBe(true);
  });

  it('takes the lab file over: backup equals it byte for byte, the new file keeps its four extensions', async () => {
    writeFileSync(xmlPath, LAB_XML, { mode: 0o644 });
    const regenerated = LAB_XML.replace(/Generated: {3}\S+/, 'Generated:   2026-12-26T00:00:00.000Z');
    const w = await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, regenerated);
    expect(w).toMatchObject({ existed: true, legacy: true });
    expect(readFileSync(w.backup, 'utf8')).toBe(LAB_XML);
    for (const n of ['1222', '1234', '2222', '2299']) expect(readFileSync(xmlPath, 'utf8')).toContain(`enrs_ivr_${n}`);
  });

  it('accepts every earlier generator layout: nested, flat with test mode, no numbers, and the header without "Layout:"', () => {
    const tm = { enabled: true, callerId: '9665', testFlowUuids: new Set([BINDINGS[0].flow_uuid]) };
    expect(ivr.isLegacyIvrDialplan(XML)).toBe(true);
    expect(ivr.isLegacyIvrDialplan(generateDialplanXml(BINDINGS, { nested: false, testMode: tm }))).toBe(true);
    expect(ivr.isLegacyIvrDialplan(generateDialplanXml([], { nested: false }))).toBe(true);
    expect(ivr.isLegacyIvrDialplan(XML.replace(/ {2}Layout: [^\n]*\n/, ''))).toBe(true);        // 0515cdd header
    expect(ivr.isLegacyIvrDialplan(XML.replace(/\n/g, '\r\n'))).toBe(true);
  });

  it('refuses anything else: other header, another extension, a non-FS-ENRS name, another action or variable, count mismatch, extra text', () => {
    const ext = '    <extension name="enrs_ivr_9" continue="false">\n      <condition field="destination_number" expression="^9$">\n' +
      '        <action application="lua"  data="ivr_executor.lua"/>\n      </condition>\n    </extension>\n';
    const cases = [
      XML.replace('ENRS IVR Dialplan', 'My Dialplan'),
      XML.replace('DO NOT EDIT MANUALLY.', 'edited'),
      XML.replace('</include>', `${ext}</include>`),                                        // one extension more than "Flow count"
      XML.replace('Flow count:  1', 'Flow count:  2').replace('</include>', ext.replace(/enrs_ivr_9/, 'customer_9') + '</include>'),
      XML.replace('data="ivr_executor.lua"', 'data="other.lua"'),
      XML.replace('application="set" data="enrs_flow_uuid=', 'application="bridge" data="enrs_flow_uuid='),
      XML.replace('data="enrs_flow_uuid=', 'data="hangup_after_bridge='),
      XML.replace('continue="false"', 'continue="true"'),
      XML.replace('</include>', '<X-PRE-PROCESS cmd="include" data="/etc/x.xml"/>\n</include>'),
      XML.replace('</include>', 'text\n</include>'),
      XML.replace('</include>', '<!-- open comment\n</include>'),
      XML + '\n<include></include>',
      '<include><extension name="enrs_ivr_1"/></include>',
      '',
    ];
    for (const c of cases) expect(ivr.isLegacyIvrDialplan(c), c.slice(0, 400)).toBe(false);
  });

  it('executor: the generator header and its configuration lines, embedded-key era or env', () => {
    expect(ivr.isLegacyIvrExecutor(LEGACY_LUA)).toBe(true);
    expect(ivr.isLegacyIvrExecutor(LUA)).toBe(true);
    expect(ivr.isLegacyIvrExecutor(LEGACY_LUA.replace('-- Generated by ENRS IVR Builder.', '-- Written by hand.'))).toBe(false);
    expect(ivr.isLegacyIvrExecutor(LEGACY_LUA.replace(/\nlocal API_BASE[^\n]*/, '\nlocal API_BASE = "x"'))).toBe(false);
    expect(ivr.isLegacyIvrExecutor('-- my own script\nsession:hangup()\n')).toBe(false);
  });
});

describe('ownership marker and classification (C-D1)', () => {
  it('a marked IVR file is FS-ENRS-owned but view-only outside IVR Deploy; an unmarked one stays enrs-legacy', async () => {
    await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
    const marked = readFileSync(xmlPath, 'utf8');
    const c = classifyFile('/etc/freeswitch/dialplan/default/enrs_ivr.xml', marked);
    expect(c).toMatchObject({ owner: OWNER.ENRS, writable: false, pipeline: 'IVR Deploy' });
    expect(classifyFile('/etc/freeswitch/dialplan/default/enrs_ivr.xml', XML)).toMatchObject({ owner: OWNER.ENRS_LEGACY, writable: false });
    expect(classifyFile('/etc/freeswitch/dialplan/default/enrs_ivr.xml', marked.replace('enrs_ivr_2222', 'enrs_ivr_3333')))
      .toMatchObject({ drift: true, writable: false });
    // other FS-ENRS-marked kinds keep their earlier rule (writable through their own path)
    const { formatMarker } = await import('../../../platform/configuration/ownership/ownership.js');
    const body = '<include/>';
    expect(classifyFile('/etc/freeswitch/dialplan/x.xml', `${formatMarker({ kind: 'policy', version: '1', generated: 't', body })}\n${body}`).writable).toBe(true);
  });

  it('the Lua marker is parsed like the XML one', async () => {
    await ivr.writeIvrFile(ivr.IVR_KIND.executor, luaPath, LUA);
    const text = readFileSync(luaPath, 'utf8');
    expect(parseMarker(text)).toMatchObject({ owner: 'fs-enrs', kind: 'ivr-executor', checksumValid: true });
    expect(parseMarker(text.replace('local MAX_STEPS', 'local  MAX_STEPS')).checksumValid).toBe(false);
  });
});

describe('writing (C1–C3): new, ours, legacy takeover, refusals', () => {
  it('first deploy: marked file, no backup, Lua 0640 and XML 0644, no temp left', async () => {
    const lua = await ivr.writeIvrFile(ivr.IVR_KIND.executor, luaPath, LUA);
    const xml = await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
    expect(lua).toMatchObject({ existed: false, legacy: false, backup: null });
    expect(xml).toMatchObject({ existed: false, legacy: false, backup: null });
    if (process.platform !== 'win32') {
      expect(mode(luaPath)).toBe(0o640);
      expect(mode(xmlPath)).toBe(0o644);
    }
    expect(names(scripts)).toEqual(['ivr_executor.lua']);
    expect(names(dialplan)).toEqual(['enrs_ivr.xml']);
    expect(readFileSync(luaPath, 'utf8')).not.toMatch(/fake-legacy-key|INTERNAL_API_KEY/);
  });

  it('our own file again: replaced, the previous one kept as a .bak hard link (target never missing)', async () => {
    await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
    const first = readFileSync(xmlPath, 'utf8');
    const ino = statSync(xmlPath).ino;
    const second = await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML.replace('Version: 2', 'Version: 3'));
    expect(second).toMatchObject({ existed: true, legacy: false });
    expect(path.posix.basename(second.backup)).toMatch(/^\.enrs_ivr\.xml\.\d+\.[0-9a-f]{12}\.bak$/);
    expect(readFileSync(second.backup, 'utf8')).toBe(first);
    if (process.platform !== 'win32') expect(statSync(second.backup).ino).toBe(ino);      // the very file that was checked
    expect(readFileSync(xmlPath, 'utf8')).toContain('Version: 3');
  });

  it('legacy takeover: an unmarked earlier-FS-ENRS file is backed up as .legacy.bak, then written with a marker', async () => {
    writeFileSync(luaPath, LEGACY_LUA, { mode: 0o640 });
    writeFileSync(xmlPath, XML, { mode: 0o644 });
    const lua = await ivr.writeIvrFile(ivr.IVR_KIND.executor, luaPath, LUA);
    const xml = await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
    expect(lua).toMatchObject({ existed: true, legacy: true });
    expect(xml).toMatchObject({ existed: true, legacy: true });
    expect(path.posix.basename(lua.backup)).toMatch(/^\.ivr_executor\.lua\.\d+\.[0-9a-f]{12}\.legacy\.bak$/);
    // fix round 1: the legacy executor's backup is a private copy without the old key, never a link
    const luaBackup = readFileSync(lua.backup, 'utf8');
    expect(luaBackup).not.toContain('fake-legacy-key');
    expect(luaBackup).toContain(ivr.REDACTED_KEY_LINE);
    expect(luaBackup).toBe(LEGACY_LUA.replace('local API_KEY      = "fake-legacy-key"', ivr.REDACTED_KEY_LINE));
    if (process.platform !== 'win32') {
      expect(statSync(lua.backup).mode & 0o777).toBe(0o600);
      expect(statSync(lua.backup).ino).not.toBe(statSync(luaPath).ino);
    }
    expect(readFileSync(xml.backup, 'utf8')).toBe(XML);                                       // no secret: kept as is
    expect(parseMarker(readFileSync(luaPath, 'utf8')).checksumValid).toBe(true);
    expect(readFileSync(luaPath, 'utf8')).not.toContain('fake-legacy-key');
  });

  it('an unmarked file FS-ENRS cannot recognise is refused and left unchanged (no temp, no backup)', async () => {
    writeFileSync(xmlPath, '<include><extension name="customer"/></include>');
    const err = await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML).catch(e => e);
    expect(err).toMatchObject({ status: 409, httpBody: { code: 'IVR_FILE_NOT_OURS' } });
    expect(err.message).toMatch(/Super Admin/);
    expect(err.message).not.toContain(root);                                               // no server path in the message
    expect(readFileSync(xmlPath, 'utf8')).toBe('<include><extension name="customer"/></include>');
    expect(names(dialplan)).toEqual(['enrs_ivr.xml']);
  });

  it('a file marked by another owner or for another kind is refused', async () => {
    await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, `${dialplan}/x.xml`, XML);
    const asLua = readFileSync(`${dialplan}/x.xml`, 'utf8');
    writeFileSync(luaPath, asLua);                                                          // an ivr-dialplan marker on the Lua path
    await expect(ivr.writeIvrFile(ivr.IVR_KIND.executor, luaPath, LUA)).rejects.toMatchObject({ httpBody: { code: 'IVR_FILE_NOT_OURS' } });
    writeFileSync(xmlPath, asLua.replace('owner=fs-enrs', 'owner=fs-cc').replace('MANAGED BY FS-ENRS', 'MANAGED BY FS-CC'));
    await expect(ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML)).rejects.toMatchObject({ httpBody: { code: 'IVR_FILE_NOT_OURS' } });
  });

  it('drift: a marked file changed by hand is refused, never overwritten', async () => {
    await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
    const edited = readFileSync(xmlPath, 'utf8').replace('</include>', '  <extension name="hand"/>\n</include>');
    writeFileSync(xmlPath, edited);
    const err = await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML).catch(e => e);
    expect(err).toMatchObject({ status: 409, httpBody: { code: 'IVR_FILE_CHANGED_BY_HAND' } });
    expect(err.message).toMatch(/changed by hand/);
    expect(readFileSync(xmlPath, 'utf8')).toBe(edited);
    expect(backups(dialplan, 'enrs_ivr.xml')).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('a link at the path is refused and not followed', async () => {
    writeFileSync(`${root}/target.xml`, XML);
    symlinkSync(`${root}/target.xml`, xmlPath);
    await expect(ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML)).rejects.toMatchObject({ httpBody: { code: 'IVR_FILE_NOT_OURS' } });
    expect(readFileSync(`${root}/target.xml`, 'utf8')).toBe(XML);
  });

  it.skipIf(process.platform === 'win32')('a world-writable folder is refused, the folder is never changed', async () => {
    chmodSync(scripts, 0o777);
    await expect(ivr.writeIvrFile(ivr.IVR_KIND.executor, luaPath, LUA)).rejects.toMatchObject({ httpBody: { code: 'IVR_FOLDER_NOT_READY' } });
    expect(mode(scripts)).toBe(0o777);
    expect(existsSync(luaPath)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('FS_GID: the executor gets the group through its open handle; the XML keeps its group', async () => {
    fsConfig.fsGid = process.getgid();
    const probe = await fsp.open(`${root}/probe`, 'w'); const FH = Object.getPrototypeOf(probe); await probe.close();
    const chown = vi.spyOn(FH, 'chown');
    await ivr.writeIvrFile(ivr.IVR_KIND.executor, luaPath, LUA);
    expect(chown).toHaveBeenCalledWith(expect.any(Number), process.getgid());
    chown.mockClear();
    await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
    expect(chown).not.toHaveBeenCalled();
    expect(statSync(luaPath).gid).toBe(process.getgid());
  });

  it.skipIf(isRoot || process.platform === 'win32')('FS_GID that cannot be applied refuses the executor write; the old file stays, no temp, no backup', async () => {
    writeFileSync(luaPath, LEGACY_LUA, { mode: 0o640 });
    fsConfig.fsGid = 0;
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const err = await ivr.writeIvrFile(ivr.IVR_KIND.executor, luaPath, LUA).catch(e => e);
    expect(err.httpBody.code).toBe('FS_GROUP_NOT_APPLIED');
    expect(readFileSync(luaPath, 'utf8')).toBe(LEGACY_LUA);
    expect(names(scripts)).toEqual(['ivr_executor.lua']);
  });

  it('old IVR temp files left by a crash are swept; recent ones and other names are kept', async () => {
    const old = `${dialplan}/.enrs_ivr.xml.123.aaaaaaaaaaaa.tmp`;
    const recent = `${dialplan}/.enrs_ivr.xml.124.bbbbbbbbbbbb.tmp`;
    const other = `${dialplan}/enrs_ivr.xml.tmp`;                                           // the earlier fixed name: not ours to remove
    for (const f of [old, recent, other]) writeFileSync(f, 'x', { mode: 0o600 });
    const past = new Date(Date.now() - STALE_TEMP_MS - 60000);
    for (const f of [old, other]) utimesSync(f, past, past);
    await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });
});

describe('restore and backups (C3)', () => {
  it('restore puts the previous file back with the right mode; with no previous file the new one is removed', async () => {
    writeFileSync(luaPath, LEGACY_LUA, { mode: 0o640 });
    const w = await ivr.writeIvrFile(ivr.IVR_KIND.executor, luaPath, LUA);
    expect(readFileSync(w.backup, 'utf8')).not.toContain('fake-legacy-key');                // backup: no key
    expect(await ivr.restoreIvrFile(w)).toEqual({ restored: true, how: 'backup' });
    expect(readFileSync(luaPath, 'utf8')).toBe(LEGACY_LUA);                                   // same deploy: the original bytes
    expect(JSON.stringify(w)).not.toContain('fake-legacy-key');                               // the in-memory copy is never serialised
    if (process.platform !== 'win32') expect(mode(luaPath)).toBe(0o640);
    const n = await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
    expect(await ivr.restoreIvrFile(n)).toEqual({ restored: true, how: 'removed' });
    expect(existsSync(xmlPath)).toBe(false);
  });

  it('restore does nothing when the file was changed after our write', async () => {
    const w = await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
    rmSync(xmlPath); writeFileSync(xmlPath, 'someone else');
    expect(await ivr.restoreIvrFile(w)).toMatchObject({ restored: false, reason: 'changed' });
    expect(readFileSync(xmlPath, 'utf8')).toBe('someone else');
  });

  it('restore does nothing when the file was rewritten in place (same inode, other content)', async () => {
    const w = await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
    writeFileSync(xmlPath, 'edited on the server, same inode');
    expect(await ivr.restoreIvrFile(w)).toMatchObject({ restored: false, reason: 'changed' });
    expect(readFileSync(xmlPath, 'utf8')).toBe('edited on the server, same inode');
  });

  it('EPERM on link (lab: protected_hardlinks=1, enrs_ivr.xml owned by root): private 0600 copy; restore and prune still work', async () => {
    writeFileSync(xmlPath, LAB_XML, { mode: 0o644 });                                          // the legacy lab file
    const link = vi.spyOn(fsp, 'link').mockRejectedValue(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
    const w = await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
    expect(link).toHaveBeenCalled();
    expect(readFileSync(w.backup, 'utf8')).toBe(LAB_XML);
    if (process.platform !== 'win32') {
      expect(mode(w.backup)).toBe(0o600);
      expect(statSync(w.backup).ino).not.toBe(statSync(xmlPath).ino);
    }
    expect(await ivr.restoreIvrFile(w)).toEqual({ restored: true, how: 'backup' });
    expect(readFileSync(xmlPath, 'utf8')).toBe(LAB_XML);
    if (process.platform !== 'win32') expect(mode(xmlPath)).toBe(0o644);                      // restored with the IVR mode
    for (let i = 0; i < 5; i++) { await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML); await new Promise(r => setTimeout(r, 3)); }
    await ivr.pruneIvrBackups(xmlPath);
    expect(backups(dialplan, 'enrs_ivr.xml').filter(n => !n.endsWith('.legacy.bak'))).toHaveLength(ivr.IVR_BACKUPS_KEPT);
    // two takeovers of the unmarked lab file (the first write, and again after the restore put it back): two
    // legacy backups, never pruned
    expect(backups(dialplan, 'enrs_ivr.xml').filter(n => n.endsWith('.legacy.bak'))).toHaveLength(2);
  });

  it('paths fs_managed_files cannot record are refused before anything is written', () => {
    for (const bad of ['relative/x.xml', '/a/../b.xml', '/a/b\n.xml', `/${'a'.repeat(500)}`]) {
      expect(() => ivr.assertRecordablePath(bad)).toThrow(expect.objectContaining({ httpBody: expect.objectContaining({ code: 'IVR_PATH_NOT_RECORDABLE' }) }));
    }
    expect(() => ivr.assertRecordablePath('/opt/freeswitch/etc/freeswitch/dialplan/default/enrs_ivr.xml')).not.toThrow();
  });

  it('pruning keeps the newest regular backups and every legacy backup', async () => {
    writeFileSync(xmlPath, XML);
    await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);                         // legacy takeover → .legacy.bak
    for (let i = 0; i < 5; i++) {
      await ivr.writeIvrFile(ivr.IVR_KIND.dialplan, xmlPath, XML);
      await new Promise(r => setTimeout(r, 3));
    }
    expect(backups(dialplan, 'enrs_ivr.xml')).toHaveLength(6);
    await ivr.pruneIvrBackups(xmlPath);
    const left = backups(dialplan, 'enrs_ivr.xml');
    expect(left.filter(n => n.endsWith('.legacy.bak'))).toHaveLength(1);
    expect(left.filter(n => !n.endsWith('.legacy.bak'))).toHaveLength(ivr.IVR_BACKUPS_KEPT);
  });
});

describe('the FreeSWITCH connection-key check (C-D2)', () => {
  it('asks FreeSWITCH with fixed inline Lua that only answers yes or no', async () => {
    expect(ivr.INTERNAL_KEY_CHECK).toBe('lua ~stream:write(((os.getenv("FS_INTERNAL_KEY") or "") ~= "") and "yes" or "no")');
    expect(await ivr.internalKeyInFreeSwitch()).toEqual({ state: 'present' });
    expect(esl.calls).toEqual([ivr.INTERNAL_KEY_CHECK]);
    esl.answer = 'no\n';
    expect(await ivr.internalKeyInFreeSwitch()).toEqual({ state: 'missing' });
    // fix round 1: the refusal says where the key must be (service environment, not vars.xml) and that a restart is needed
    expect(ivr.keyMissingError().message).toMatch(/systemd drop-in/);
    expect(ivr.keyMissingError().message).toMatch(/not in vars\.xml/);
    expect(ivr.keyMissingError().message).toMatch(/restarted/);
    expect(ivr.keyNotConfirmedError('unreachable').message).toMatch(/not in vars\.xml/);
    esl.answer = '-ERR lua Command not found!\n';
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    expect(await ivr.internalKeyInFreeSwitch()).toEqual({ state: 'unexpected' });
    esl.throws = 'ESL not connected';
    expect(await ivr.internalKeyInFreeSwitch()).toMatchObject({ state: 'unreachable' });
  });

  it('the inline check is valid Lua that never writes the key itself (run under Fengari)', async () => {
    const { lua, lauxlib, lualib, to_luastring, to_jsstring } = await import('fengari');
    for (const env of ['secret-value', '', null]) {
      const L = lauxlib.luaL_newstate();
      lualib.luaL_openlibs(L);
      const out = [];
      const boot = `os.getenv = function(k) if k == "FS_INTERNAL_KEY" then return ${env == null ? 'nil' : JSON.stringify(env)} end end
        stream = { write = function(self, s) __out(s) end }`;
      lua.lua_pushjsfunction(L, (Ls) => { out.push(to_jsstring(lua.lua_tostring(Ls, 1))); return 0; });
      lua.lua_setglobal(L, to_luastring('__out'));
      expect(lauxlib.luaL_dostring(L, to_luastring(boot))).toBe(lua.LUA_OK);
      expect(lauxlib.luaL_dostring(L, to_luastring(ivr.INTERNAL_KEY_CHECK.replace(/^lua ~/, '')))).toBe(lua.LUA_OK);
      expect(out).toEqual([env ? 'yes' : 'no']);
    }
  });

  it('executorReadsKeyFromEnv: only the marked env version counts', async () => {
    expect(await ivr.executorReadsKeyFromEnv(luaPath)).toBe(false);                         // no file
    writeFileSync(luaPath, LEGACY_LUA);
    expect(await ivr.executorReadsKeyFromEnv(luaPath)).toBe(false);                         // legacy, embedded key
    rmSync(luaPath);
    await ivr.writeIvrFile(ivr.IVR_KIND.executor, luaPath, LUA);
    expect(await ivr.executorReadsKeyFromEnv(luaPath)).toBe(true);
  });
});
