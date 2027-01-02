/**
 * D-2 — removing a deleted gateway from FreeSWITCH (services/gatewayRemoval.js), unit level:
 * order of the steps, the content proof (R-3 + owner amendment), the no-file branches (R-9), crash
 * recovery, and every refusal and restore path (plan §3.3 steps 0–9, AC3–AC6, AC9–AC10, AC13).
 * The database is a small fake (answers by statement); the SIP profiles folder is a real temp folder,
 * written and read by the real gatewayFileWriter; FreeSWITCH is fixtures/fakeSofia.js.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync, symlinkSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { createHash, randomBytes } from 'crypto';

const scratch = mkdtempSync(path.join(tmpdir(), 'gw-removal-'));
const root = path.join(scratch, 'sip_profiles').replace(/\\/g, '/');
const ext = `${root}/external`;
process.env.FS_SIP_PROFILE_DIR = root;
process.env.FS_CONF_DIR = path.join(scratch, 'conf').replace(/\\/g, '/');

let sofia;
let db;
const events = [];
const eslCommand = vi.fn();
let txn = 0;
const hooks = {};

function answer(sql, params, t) {
  if (sql === 'AUDIT') { events.push('audit'); db.auditTxn = t; return { rows: [] }; }
  if (/fs-enrs:gateway-deploy/.test(sql)) { db.nameLockTxn = t; return { rows: [{ ok: !db.nameBusy }] }; }
  if (/fs-enrs:gateway-reload/.test(sql)) return { rows: [{ ok: !db.profileBusy }] };
  if (/pg_advisory_xact_lock_shared/.test(sql)) return { rows: [] };
  if (/clock_timestamp\(\)\) \* 1000/.test(sql)) return { rows: [{ ms: String(db.clockMs ?? Date.now()) }] };   // the database clock
  if (/SET deploy_message = \$2/.test(sql)) db.messageSql.push(sql);
  if (/FROM sip_gateways WHERE id = \$1 AND deleted_at IS NOT NULL/.test(sql)) return { rows: db.first ? [db.first] : [] };
  if (/runtime_released_at IS NULL\s+ORDER BY last_deployed_at DESC/.test(sql)) return { rows: db.holding };
  if (/deleted_at IS NULL AND last_deployed_at IS NOT NULL\s+LIMIT 1/.test(sql)) return { rows: db.active ? [db.active] : [] };
  if (/'ens_campaign' AS kind/.test(sql)) { db.useParams = params; return { rows: db.uses }; }
  if (/'dialplan' AS kind/.test(sql)) { db.dialParams = params; return { rows: db.dial }; }
  if (/runtime_released_at = t\.ts/.test(sql)) {
    events.push('release'); db.releaseTxn = t; db.releaseMark = params[1];
    return { rows: db.holding.map(r => ({ id: r.id })) };
  }
  if (/runtime_released_at = \(SELECT runtime_released_at/.test(sql)) return { rows: db.group || [] };
  if (/SET deploy_message = NULL WHERE id = ANY/.test(sql)) { db.cleared.push(params[0]); return { rows: [] }; }
  if (/SET deploy_message = \$2/.test(sql)) { db.messages.push(params[1]); return { rows: [] }; }
  return { rows: [] };
}
vi.mock('../../db/pool.js', () => ({
  query: vi.fn(async (sql, params) => answer(sql, params, 'pool')),
  withTransaction: vi.fn(async (fn) => { const t = ++txn; return fn(async (sql, params) => answer(sql, params, t)); }),
}));
vi.mock('../../services/fsServerService.js', () => ({
  ENRS_GATEWAY_MARKER: 'ENRS SIP Gateway:',
  SERVER_LOCK_SQL: '1',
  deployRefusal: vi.fn(async () => db.refusal || null),
  writeAudit: vi.fn(async (tq, userId, action, type, id, details) => { db.audit = { userId, action, type, id, details }; await tq('AUDIT'); await hooks.afterAudit?.(); }),
}));
vi.mock('../../services/eslService.js', () => ({ eslCommand: (cmd) => eslCommand(cmd) }));
// PR-E: the shared FreeSWITCH writer lock waits on a real child process, which the fake timers here cannot drive;
// a recording double with the same session rules stands in (the real lock: unit/fsWriterLock.test.js).
vi.mock('../../services/fsWriterLock.js', () => import('../fixtures/fakeWriterLock.js'));
vi.mock('../../services/gatewayFileWriter.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real,
    otherFileDefinesGateway: vi.fn(async (...a) => { await hooks.onScan?.(); return real.otherFileDefinesGateway(...a); }),
    inspectGatewayFile: vi.fn(async (p) => { await hooks.onInspect?.(p); return real.inspectGatewayFile(p); }),
    deleteGatewayBackup: vi.fn(async (p) => { await hooks.onDelete?.(p); return real.deleteGatewayBackup(p); }),
  };
});

const { createFakeSofia } = await import('../fixtures/fakeSofia.js');
const { generateGatewayXml } = await import('../../utils/gatewayXmlGenerator.js');
const { removeGatewayFromServer, CLEANUP_FILE_LEFT, dialStringPattern, removalLimits } = await import('../../services/gatewayRemoval.js');
const { deployLimits } = await import('../../services/gatewayRuntime.js');
const { logger } = await import('../../infrastructure/logger.js');
const { fakeLock, resetFakeLock, currentFsWriterGeneration } = await import('../fixtures/fakeWriterLock.js');

const checksumOf = (xml) => createHash('sha256').update(xml.replace(/^ {2}Generated: [^\n]*\n/m, '')).digest('hex');
const base = { id: 7, tenant_id: 3, name: 'zz_gw', type: 'generic_sip', host: '10.0.0.1', port: 5060, username: 'u1',
  password: 'pw-not-logged', register: true, caller_id_in_from: false, is_active: false,
  last_deployed_at: new Date(Date.now() - 7200e3), runtime_released_at: null, deploy_message: null, deleted_at: new Date(Date.now() - 3600e3) };
base.deployed_checksum = checksumOf(generateGatewayXml(base));

const file = (n = 'zz_gw') => `${ext}/${n}.xml`;
const backups = () => readdirSync(ext).filter(f => f.endsWith('.removed'));
const cmds = () => eslCommand.mock.calls.map(c => c[0]);
const actions = () => cmds().filter(c => !c.startsWith('sofia status'));
function placeAndLoad(gw = base, text = generateGatewayXml(gw)) {
  writeFileSync(file(gw.name), text);
  return sofia.rescanNow();
}
function useRow(row) { db.first = row; db.holding = [row]; }

// Fake time for the FreeSWITCH waits (setTimeout / Date), real time for the file system.
async function run(id = base.id) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  let done = false;
  const out = removeGatewayFromServer(id, { userId: 42 }).then(v => ({ v }), e => ({ e })).finally(() => { done = true; });
  try {
    while (!done) { await vi.advanceTimersByTimeAsync(250); await new Promise(r => setImmediate(r)); }
  } finally { vi.useRealTimers(); }
  const r = await out;
  if (r.e) throw r.e;
  return r.v;
}

let warn, error;
beforeEach(async () => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(`${root}/internal`, { recursive: true });
  sofia = createFakeSofia(ext);
  eslCommand.mockReset();
  eslCommand.mockImplementation((cmd) => { events.push(cmd.startsWith('sofia status') ? 'status' : cmd); return sofia.command(cmd); });
  events.length = 0;
  for (const k of Object.keys(hooks)) delete hooks[k];
  // The fake clock runs ahead while real file I/O is pending: the start budget is tested on its own.
  removalLimits.startBudgetMs = 1e9;
  db = { holding: [], uses: [], dial: [], messages: [], messageSql: [], cleared: [], refusal: null, active: null, nameBusy: false, profileBusy: false };
  useRow({ ...base });
  resetFakeLock();
  warn = vi.spyOn(logger, 'warn');
  error = vi.spyOn(logger, 'error');
  await placeAndLoad();
  eslCommand.mockClear();
  events.length = 0;
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('success: order and release (AC1, R-4)', () => {
  it('moves the file aside, reloadxml, killgw, waits gone; then releases + audits in the lock transaction; deletes the backup', async () => {
    eslCommand.mockImplementation((cmd) => {
      if (cmd === 'reloadxml') events.push(existsSync(file()) ? 'file-still-there' : `moved:${backups().length}`);
      events.push(cmd.startsWith('sofia status') ? 'status' : cmd);
      return sofia.command(cmd);
    });
    const r = await run();
    expect(r).toEqual({ runtime: 'removed', reason: 'Removed from FreeSWITCH.', warnings: [] });
    expect(actions()).toEqual(['reloadxml', 'sofia profile external killgw zz_gw']);     // no rescan, never a profile restart
    const e = events.filter(x => x !== 'status');
    expect(e).toEqual(['moved:1', 'reloadxml', 'sofia profile external killgw zz_gw', 'release', 'audit']);
    expect(db.releaseTxn).toBe(db.nameLockTxn);                                         // release commits with the locks
    expect(db.auditTxn).toBe(db.nameLockTxn);
    expect(db.audit).toMatchObject({ userId: 42, action: 'gateway.runtime_removed', type: 'sip_gateway', id: 7,
      details: { name: 'zz_gw', gateway_ids: [7], content_match: 'deployed_checksum', file_moved: true, removed_from_freeswitch: true } });
    expect(existsSync(file())).toBe(false);
    expect(backups()).toEqual([]);                                                       // backup deleted after the commit
    expect(db.releaseMark).toBe(CLEANUP_FILE_LEFT);                                     // marked in the release (S-L2) …
    expect(db.cleared).toEqual([[7]]);                                                   // … cleared after the delete
    expect(sofia.loaded.has('zz_gw')).toBe(false);
    expect(JSON.stringify(warn.mock.calls) + JSON.stringify(error.mock.calls)).not.toContain('pw-not-logged');
  });

  it('a registering gateway gets the un-REGISTER settle; a NOREG one does not', async () => {
    let regStart, regEnd;
    eslCommand.mockImplementation((cmd) => { if (cmd.includes('killgw')) regStart = Date.now(); return sofia.command(cmd); });
    hooks.afterAudit = () => { regEnd = Date.now(); };
    const reg = await run();
    expect(reg.runtime).toBe('removed');
    // NOREG: status check only, no settle (the fake clock would show 3 s more)
    const noreg = { ...base, id: 8, name: 'zz_noreg', register: false };
    noreg.deployed_checksum = checksumOf(generateGatewayXml(noreg));
    useRow(noreg);
    await placeAndLoad(noreg);
    let fakeStart, fakeEnd;
    eslCommand.mockImplementation((cmd) => {
      if (cmd.includes('killgw')) fakeStart = Date.now();
      return sofia.command(cmd);
    });
    hooks.afterAudit = () => { fakeEnd = Date.now(); };
    expect((await run(8)).runtime).toBe('removed');
    expect(regEnd - regStart).toBeGreaterThanOrEqual(3000);                 // fake clock: the 3 s settle
    expect(fakeEnd - fakeStart).toBeLessThan(3000);
  });

  it('all deleted rows holding the name are released together (R-4: one file)', async () => {
    const older = { ...base, id: 5, last_deployed_at: new Date(Date.now() - 3600e3), deployed_checksum: null };
    db.holding = [{ ...base }, older];
    const r = await run();
    expect(r.runtime).toBe('removed');
    expect(db.audit.details.gateway_ids).toEqual([7, 5]);
  });
});

describe('R-3 content proof (AC4) and the owner amendment', () => {
  it('a file without the FS-ENRS marker is left, nothing released, operator log', async () => {
    writeFileSync(file(), '<include><gateway name="zz_gw"><param name="password" value="theirs"/></gateway></include>');
    const r = await run();
    expect(r.runtime).toBe('kept');
    expect(r.reason).toMatch(/changed outside FS-ENRS or cannot be checked/);
    expect(r.reason).not.toMatch(/\/|sip_profiles/);                                    // no server paths
    expect(actions()).toEqual([]);
    expect(existsSync(file())).toBe(true);
    expect(events).not.toContain('release');
    expect(db.messages.at(-1)).toBe(r.reason);                                            // kept on the rows
  });

  it('a marker file matching neither the deployed fingerprint nor the saved settings is left', async () => {
    writeFileSync(file(), generateGatewayXml({ ...base, host: '10.9.9.9' }));
    expect((await run()).runtime).toBe('kept');
    expect(existsSync(file())).toBe(true);
    expect(warn.mock.calls.some(c => /matches neither/.test(c[1]))).toBe(true);
  });

  it('amendment: a file matching what the row would write now counts (deploy wrote it, FreeSWITCH did not load it)', async () => {
    useRow({ ...base, deployed_checksum: checksumOf(generateGatewayXml({ ...base, host: '10.5.5.5' })) });
    const r = await run();
    expect(r.runtime).toBe('removed');
    expect(db.audit.details.content_match).toBe('current_settings');
  });

  it('a gateway without a recorded fingerprint: marker only, with an operator log', async () => {
    useRow({ ...base, deployed_checksum: null });
    writeFileSync(file(), generateGatewayXml({ ...base, password: 'an-older-password' }));   // matches neither: marker decides
    const r = await run();
    expect(r.runtime).toBe('removed');
    expect(db.audit.details.content_match).toBe('marker_only');
    expect(warn.mock.calls.some(c => /marker only/.test(c[1]))).toBe(true);
  });

  it('a link, or an oversized file, at the path is never followed or moved', async () => {
    const target = `${scratch}/elsewhere.xml`;
    writeFileSync(target, generateGatewayXml(base));
    rmSync(file());
    symlinkSync(target, file());
    expect((await run()).runtime).toBe('kept');
    expect(readdirSync(ext)).toContain('zz_gw.xml');
    expect(existsSync(target)).toBe(true);
    rmSync(file());
    writeFileSync(file(), `<!-- ENRS SIP Gateway: zz_gw -->${' '.repeat(1024 * 1024 + 10)}`);
    expect((await run()).runtime).toBe('kept');
    expect(existsSync(file())).toBe(true);
    expect(events).not.toContain('release');
  });

  it('a file swapped after the check is not moved (re-check before and after the rename)', async () => {
    hooks.onScan = () => { rmSync(file()); writeFileSync(file(), generateGatewayXml(base)); };   // same content, new file
    const r = await run();
    expect(r.runtime).toBe('kept');
    expect(existsSync(file())).toBe(true);
    expect(backups()).toEqual([]);
    expect(actions()).toEqual([]);
  });
});

describe('R-9: no file at the path (AC5)', () => {
  it('no file and FreeSWITCH does not run it → released without any FreeSWITCH change', async () => {
    rmSync(file());
    sofia.loaded.delete('zz_gw');
    const r = await run();
    expect(r.runtime).toBe('released');
    expect(actions()).toEqual(['reloadxml']);                         // FS-L1: FreeSWITCH reads its XML first, no killgw
    expect(db.audit.details).toMatchObject({ file_moved: false, removed_from_freeswitch: false, content_match: 'nothing_left' });
  });

  it('FS-L1: that release waits when reloadxml is not +OK [Success]', async () => {
    rmSync(file());
    sofia.loaded.delete('zz_gw');
    sofia.state.reloadFails = true;
    const r = await run();
    expect(r).toMatchObject({ runtime: 'waiting', reason: expect.stringContaining('could not read its configuration') });
    expect(events).not.toContain('release');
  });

  it('no file, FreeSWITCH runs it, the row has a deployed fingerprint, no other definer → reloadxml + killgw', async () => {
    rmSync(file());
    const r = await run();
    expect(r.runtime).toBe('removed');
    expect(actions()).toEqual(['reloadxml', 'sofia profile external killgw zz_gw']);
    expect(db.audit.details.content_match).toBe('no_file_deployed_checksum');
  });

  it('no file, FreeSWITCH runs it, but FS-ENRS never verified it (no fingerprint) → kept, no killgw', async () => {
    rmSync(file());
    useRow({ ...base, deployed_checksum: null });
    const r = await run();
    expect(r.runtime).toBe('kept');
    expect(r.reason).toMatch(/never confirmed/);
    expect(actions()).toEqual([]);
  });

  it('no file, FreeSWITCH runs it, another file defines the name → kept, no killgw', async () => {
    rmSync(file());
    writeFileSync(`${ext}/carrier.xml`, '<include><gateway name="zz_gw"></gateway></include>');
    expect((await run()).runtime).toBe('kept');
    expect(actions()).toEqual([]);
  });
});

describe('another profile, another definer, unreadable entry (AC6)', () => {
  it('FreeSWITCH runs the name in another profile → kept, the file is untouched', async () => {
    sofia.loaded.delete('zz_gw');
    sofia.addForeign('zz_gw', { profile: 'internal' });
    const r = await run();
    expect(r.runtime).toBe('kept');
    expect(r.reason).toMatch(/another SIP profile/);
    expect(existsSync(file())).toBe(true);
    expect(actions()).toEqual([]);
  });

  it('another SIP profile file defines the name → kept', async () => {
    writeFileSync(`${root}/internal/x.xml`, '<include><gateway name="zz_gw"/></include>');
    expect((await run()).reason).toMatch(/another FreeSWITCH SIP profile file/);
    expect(existsSync(file())).toBe(true);
  });

  it('an entry that cannot be checked while FreeSWITCH runs it (a link) → kept', async () => {
    symlinkSync(`${scratch}/nowhere.xml`, `${root}/internal/linked.xml`);
    expect((await run()).reason).toMatch(/cannot be checked/);
    expect(existsSync(file())).toBe(true);
  });
});

describe('refusals before anything is touched (AC3, AC7, AC8, AC11)', () => {
  it('server not set up → waiting with the server message; FreeSWITCH not even asked', async () => {
    db.refusal = { code: 'SERVER_NOT_READY', message: 'Gateway deploys are paused: a Super Admin must first record how this FreeSWITCH server is used.' };
    const r = await run();
    expect(r.runtime).toBe('waiting');
    expect(r.reason).toMatch(/Gateway deploys are paused/);
    expect(cmds()).toEqual([]);
  });

  it('R-1: an active deployed gateway of the name → kept, names it; FreeSWITCH not asked', async () => {
    db.active = { id: 9, name: 'zz_gw' };
    const r = await run();
    expect(r).toMatchObject({ runtime: 'kept', reason: expect.stringContaining('in use by the active gateway "zz_gw"') });
    expect(cmds()).toEqual([]);
    expect(existsSync(file())).toBe(true);
  });

  it('locks busy (a deploy of the name, or another reload on the profile) → "try again", nothing done', async () => {
    db.nameBusy = true;
    expect((await run()).reason).toMatch(/another change to this gateway.*is running.*Try again/);   // A-L4: neutral
    db.nameBusy = false; db.profileBusy = true;
    const keep = deployLimits.profileWaitMs;
    deployLimits.profileWaitMs = 600;
    try { expect((await run()).runtime).toBe('waiting'); } finally { deployLimits.profileWaitMs = keep; }
    expect(cmds()).toEqual([]);
    expect(existsSync(file())).toBe(true);
  });

  it('FreeSWITCH cannot be asked → waiting, nothing changed', async () => {
    eslCommand.mockImplementation(async () => { throw new Error('ESL down'); });
    const r = await run();
    expect(r.reason).toMatch(/could not ask FreeSWITCH/);
    expect(existsSync(file())).toBe(true);
  });

  it('same tenant still dials it by name → waiting with the configuration name; other tenants only logged', async () => {
    db.uses = [{ kind: 'ers_override', tenant_id: 3, config_id: 4, config_name: 'Plant ERS' }];
    const r = await run();
    expect(r).toMatchObject({ runtime: 'waiting', reason: expect.stringContaining('emergency response configuration "Plant ERS"') });
    expect(db.useParams).toEqual(['zz_gw', 3]);
    expect(existsSync(file())).toBe(true);
    expect(actions()).toEqual([]);

    db.uses = [{ kind: 'ens_override', tenant_id: 99, config_id: 1, config_name: 'Other tenant ENS' }];
    const r2 = await run();
    expect(r2.runtime).toBe('removed');
    expect(JSON.stringify(r2)).not.toContain('Other tenant');
    expect(warn.mock.calls.some(c => /another tenant/.test(c[1]))).toBe(true);
  });

  it('a campaign / ENS configuration message per kind', async () => {
    db.uses = [{ kind: 'ens_campaign', tenant_id: 3, config_id: 2, config_name: 'Fire drill' }];
    expect((await run()).reason).toMatch(/campaign of "Fire drill" is still calling/);
    db.uses = [{ kind: 'ens_sip_gateway', tenant_id: 3, config_id: 2, config_name: 'Fire drill' }];
    expect((await run()).reason).toMatch(/emergency notification configuration "Fire drill"/);
  });

  it('a dialplan / IVR dial string naming it → warning, not blocking', async () => {
    db.dial = [{ kind: 'dialplan', tenant_id: null, id: 1 }];
    const r = await run();
    expect(r.runtime).toBe('removed');
    expect(r.warnings).toEqual([expect.stringContaining('dialplan or IVR flow still names gateway "zz_gw"')]);
    expect(db.dialParams).toEqual([dialStringPattern('zz_gw')]);
  });
});

describe('failures after the move: the file is put back (AC9, step 9)', () => {
  it('reloadxml not Success → file renamed back, no killgw, nothing released', async () => {
    sofia.state.reloadFails = true;
    const r = await run();
    expect(r.reason).toMatch(/could not read its configuration/);
    expect(actions()).toEqual(['reloadxml']);
    expect(readFileSync(file(), 'utf8')).toContain('ENRS SIP Gateway: zz_gw');
    expect(backups()).toEqual([]);
    expect(sofia.loaded.has('zz_gw')).toBe(true);
    expect(events).not.toContain('release');
  });

  it('killgw times out (FreeSWITCH ran it) → put back: reloadxml → wait gone → rescan → verified as before', async () => {
    eslCommand.mockImplementation(async (cmd) => {
      const out = await sofia.command(cmd);
      if (cmd.includes('killgw')) throw new Error('ESL timeout');
      return out;
    });
    const before = { ...sofia.loaded.get('zz_gw') };
    const r = await run();
    expect(r.reason).toMatch(/stopped answering\. It was put back and runs as before/);
    expect(actions()).toEqual(['reloadxml', 'sofia profile external killgw zz_gw', 'reloadxml', 'sofia profile external rescan']);
    expect(sofia.loaded.get('zz_gw')).toMatchObject({ proxy: before.proxy, username: before.username });
    expect(existsSync(file())).toBe(true);
    expect(backups()).toEqual([]);
    expect(events).not.toContain('release');
  });

  it('still loaded after the wait → put back (it never went), nothing released', async () => {
    sofia = createFakeSofia(ext, { killDelay: 100000 });
    await sofia.rescanNow();
    eslCommand.mockImplementation((cmd) => sofia.command(cmd));
    const r = await run();
    expect(r.reason).toMatch(/did not confirm the removal in time\. It was put back/);
    expect(existsSync(file())).toBe(true);
    expect(sofia.loaded.has('zz_gw')).toBe(true);
    expect(events).not.toContain('release');
  });

  it('FreeSWITCH goes silent after killgw → could not be put back, operator log, nothing released', async () => {
    let silent = false;
    sofia = createFakeSofia(ext, { killDelay: 100000 });
    await sofia.rescanNow();
    eslCommand.mockImplementation(async (cmd) => {
      if (silent) throw new Error('ESL down');
      const out = await sofia.command(cmd);
      if (cmd.includes('killgw')) silent = true;
      return out;
    });
    const r = await run();
    expect(r.reason).toMatch(/could not be put back.*Ask the server operator/);
    expect(error.mock.calls.some(c => /could not be put back/.test(c[1]))).toBe(true);
    expect(existsSync(file())).toBe(true);                                // the rename back worked; the reload did not
    expect(events).not.toContain('release');
  });

  it('restore reloadxml not Success → could not be put back', async () => {
    sofia = createFakeSofia(ext, { killDelay: 100000 });
    await sofia.rescanNow();
    eslCommand.mockImplementation(async (cmd) => {
      const out = await sofia.command(cmd);
      if (cmd.includes('killgw')) sofia.state.reloadFails = true;
      return out;
    });
    const r = await run();
    expect(r.reason).toMatch(/could not be put back/);
    expect(error.mock.calls.some(c => c[0].step === 'reloadxml')).toBe(true);
    expect(events).not.toContain('release');
  });
});

describe('crash recovery (AC10, step 0)', () => {
  const leftover = (ms = Date.now()) => `${ext}/.zz_gw.xml.${ms}.abcdefabcdef.removed`;   // this life: after the delete

  it('a leftover backup, no file, FreeSWITCH does not run it → the earlier removal finished: released, backup deleted', async () => {
    rmSync(file());
    writeFileSync(leftover(), generateGatewayXml(base));
    sofia.loaded.delete('zz_gw');
    const r = await run();
    expect(r.runtime).toBe('released');
    expect(db.audit.details.content_match).toBe('earlier_removal_finished');
    expect(backups()).toEqual([]);
    expect(actions()).toEqual(['reloadxml']);                         // FS-L1
  });

  it('a leftover backup, no file, FreeSWITCH still runs it → put back, "interrupted and undone"', async () => {
    rmSync(file());
    writeFileSync(leftover(), generateGatewayXml(base));
    const r = await run();
    expect(r).toMatchObject({ runtime: 'waiting', reason: expect.stringContaining('interrupted and has been undone') });
    expect(existsSync(file())).toBe(true);
    expect(backups()).toEqual([]);
    expect(actions()).toEqual(['reloadxml']);
    expect(events).not.toContain('release');
  });

  it('a backup that is not ours (no marker) is never touched', async () => {
    const theirs = leftover();
    writeFileSync(theirs, 'not ours');
    const r = await run();
    expect(r.runtime).toBe('removed');
    expect(readFileSync(theirs, 'utf8')).toBe('not ours');
  });

  it.skipIf(process.getuid?.() === 0)('the backup cannot be deleted after the release → name stays released; shown and logged', async () => {   // root ignores folder permissions
    hooks.afterAudit = () => chmodSync(ext, 0o555);
    try {
      const r = await run();
      expect(r.runtime).toBe('removed');
      expect(r.warnings).toEqual([expect.stringContaining('clean-up file was left')]);
      expect(db.releaseMark).toBe(CLEANUP_FILE_LEFT);                 // set by the release itself (S-L2)
      expect(db.cleared).toEqual([]);                                 // and not cleared
      expect(warn.mock.calls.some(c => /backup file could not be deleted/.test(c[1]))).toBe(true);
    } finally { chmodSync(ext, 0o755); }
    expect(backups().length).toBe(1);
  });
});

describe('idempotent entry', () => {
  it('a gateway already released or never deployed → released, nothing asked', async () => {
    db.first = { ...base, runtime_released_at: new Date() };
    expect((await run()).runtime).toBe('released');
    db.first = { ...base, last_deployed_at: null };
    expect((await run()).runtime).toBe('released');
    expect(cmds()).toEqual([]);
  });
});

describe('review round 1: backup lives, step 0, guards (S-M1, A-M1, B-M1, S-L2, FS-L1–L3, Q-M1)', () => {
  const backupAt = (ms) => `${ext}/.zz_gw.xml.${ms}.0123456789ab.removed`;

  it('S-M1: a backup from an earlier, released life of the name is never restored; it is deleted and the removal goes on', async () => {
    rmSync(file());                                                      // FreeSWITCH runs it, no file (R-9)
    const old = backupAt(base.deleted_at.getTime() - 60e3);              // made before this life's delete
    writeFileSync(old, generateGatewayXml({ ...base, host: '10.66.66.66', password: 'earlier-tenant-secret' }));
    const r = await run();
    expect(r.runtime).toBe('removed');                                    // old code: put it back ("interrupted")
    expect(existsSync(old)).toBe(false);
    expect(existsSync(file())).toBe(false);                              // the old credentials were not put back
    expect(actions()).toEqual(['reloadxml', 'sofia profile external killgw zz_gw']);
  });

  it('A-M1: an earlier life\'s backup next to the gateway file does not block the name (no "kept")', async () => {
    writeFileSync(backupAt(base.deleted_at.getTime() - 60e3), generateGatewayXml({ ...base, host: '10.66.66.66' }));
    expect((await run()).runtime).toBe('removed');
    expect(backups()).toEqual([]);
  });

  it('m3: a backup of THIS life next to a different gateway file → kept, both left alone', async () => {
    const mine = backupAt(Date.now());
    writeFileSync(mine, generateGatewayXml({ ...base, host: '10.77.77.77' }));
    const r = await run();
    expect(r).toMatchObject({ runtime: 'kept', reason: expect.stringContaining('from an earlier removal') });
    expect(existsSync(mine)).toBe(true);
    expect(existsSync(file())).toBe(true);
    expect(actions()).toEqual([]);
  });

  it('FS-L2: an earlier removal that finished still waits while the same tenant dials the gateway by name', async () => {
    rmSync(file());
    writeFileSync(backupAt(Date.now()), generateGatewayXml(base));
    sofia.loaded.delete('zz_gw');
    db.uses = [{ kind: 'ens_override', tenant_id: 3, config_id: 4, config_name: 'Plant ENS' }];
    const r = await run();
    expect(r).toMatchObject({ runtime: 'waiting', reason: expect.stringContaining('"Plant ENS"') });
    expect(events).not.toContain('release');
  });

  it('FS-L3: an interrupted removal is not put back when FreeSWITCH runs the name in another profile', async () => {
    rmSync(file());
    const mine = backupAt(Date.now());
    writeFileSync(mine, generateGatewayXml(base));
    sofia.loaded.delete('zz_gw');
    sofia.addForeign('zz_gw', { profile: 'internal' });
    const r = await run();
    expect(r).toMatchObject({ runtime: 'kept', reason: expect.stringContaining('another SIP profile') });
    expect(existsSync(file())).toBe(false);
    expect(existsSync(mine)).toBe(true);
  });

  it('S-L2: a crash between the release commit and the backup delete leaves the clean-up mark set', async () => {
    hooks.onDelete = () => { throw new Error('process killed'); };
    await expect(run()).rejects.toThrow('process killed');
    expect(events).toContain('release');
    expect(db.releaseMark).toBe(CLEANUP_FILE_LEFT);                       // old code released with NULL
    expect(db.cleared).toEqual([]);
    expect(backups().length).toBe(1);
  });

  it('m4 / B-M1 / B-L2: the retry deletes this release\'s backup, never a later one, and clears all rows released together', async () => {
    const releasedAt = Date.now() - 1000;
    db.first = { ...base, runtime_released_at: new Date(releasedAt), deploy_message: CLEANUP_FILE_LEFT };
    db.group = [{ id: 7, runtime_released_at: new Date(releasedAt) }, { id: 5, runtime_released_at: new Date(releasedAt) }];
    const mine = backupAt(releasedAt - 5);
    const later = `${ext}/.zz_gw.xml.${releasedAt + 500}.fedcba987654.removed`;
    writeFileSync(mine, generateGatewayXml(base));
    writeFileSync(later, generateGatewayXml(base));
    const r = await run();
    expect(r).toEqual({ runtime: 'released', reason: expect.any(String), warnings: [] });
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(later)).toBe(true);
    expect(db.cleared).toEqual([[7, 5]]);
    expect(cmds()).toEqual([]);
  });

  it('the retry never reports success while the backup is still there', async () => {
    const releasedAt = Date.now() - 1000;
    db.first = { ...base, runtime_released_at: new Date(releasedAt), deploy_message: CLEANUP_FILE_LEFT };
    db.group = [{ id: 7, runtime_released_at: new Date(releasedAt) }];
    writeFileSync(backupAt(releasedAt - 5), generateGatewayXml(base));
    hooks.onDelete = () => {};                                            // the real delete runs …
    const real = (await import('../../services/gatewayFileWriter.js')).deleteGatewayBackup;
    real.mockImplementationOnce(async () => 'EACCES');                    // … except this once: it fails
    const r = await run();
    expect(r.warnings).toEqual([expect.stringContaining('clean-up file was left')]);
    expect(db.cleared).toEqual([]);
  });

  it('m1: the moved file is checked again; one swapped in between the rename and the check is put back, nothing removed', async () => {
    hooks.onInspect = (p) => {
      if (!p.endsWith('.removed')) return;
      rmSync(p); writeFileSync(p, generateGatewayXml({ ...base, host: '10.99.99.99' }));
    };
    const r = await run();
    expect(r.runtime).toBe('kept');
    expect(actions()).toEqual([]);
    expect(events).not.toContain('release');
    expect(readFileSync(file(), 'utf8')).toContain('10.99.99.99');        // put back where it was, not deleted
  });

  it('review fix: a file without the FS-ENRS marker, moved aside by this section, is put back as it was (same entry), nothing removed', async () => {
    const foreign = '<include><gateway name="zz_gw"><param name="proxy" value="10.55.55.55"/></gateway></include>\n';
    hooks.onInspect = (p) => {
      if (!p.endsWith('.removed')) return;
      writeFileSync(p, foreign);                                         // same inode, content changed in place
    };
    const r = await run();
    expect(r.runtime).toBe('kept');
    expect(actions()).toEqual([]);
    expect(events).not.toContain('release');
    expect(readFileSync(file(), 'utf8')).toBe(foreign);                  // put back (was refused: not 'ours')
    expect(backups()).toEqual([]);
  });

  it('m2: FreeSWITCH runs the gateway again at the final check → not released, file put back', async () => {
    let armed = false; let goneSeen = false;
    eslCommand.mockImplementation(async (cmd) => {
      if (cmd.includes('killgw')) armed = true;
      if (armed && goneSeen && cmd.startsWith('sofia status') && !sofia.loaded.has('zz_gw')) {
        sofia.loaded.set('zz_gw', { name: 'zz_gw', profile: 'external', proxy: '10.0.0.1:5060', username: 'u1', realm: '10.0.0.1', register: true });
      }
      const out = await sofia.command(cmd);
      if (armed && /Invalid Gateway/.test(out)) goneSeen = true;
      return out;
    });
    const r = await run();
    expect(r).toMatchObject({ runtime: 'waiting', reason: expect.stringContaining('did not confirm') });
    expect(events).not.toContain('release');
    expect(existsSync(file())).toBe(true);
  });

  it('m5: a deleted gateway of the same name in other letter case with its own file → kept', async () => {
    db.holding = [{ ...base }, { ...base, id: 5, name: 'ZZ_GW', last_deployed_at: new Date(Date.now() - 9e6) }];
    writeFileSync(file('ZZ_GW'), generateGatewayXml({ ...base, name: 'ZZ_GW' }));
    const r = await run();
    expect(r).toMatchObject({ runtime: 'kept', reason: expect.stringContaining('other letter case') });
    expect(existsSync(file())).toBe(true);
    expect(actions()).toEqual([]);
  });

  it('time budget: when the waits before any change took too long, nothing is touched', async () => {
    removalLimits.startBudgetMs = 15000;
    let first = true;
    eslCommand.mockImplementation(async (cmd) => {
      if (first && cmd.startsWith('sofia status')) { first = false; await new Promise(r => setTimeout(r, 16000)); }
      return sofia.command(cmd);
    });
    const r = await run();
    expect(r).toMatchObject({ runtime: 'waiting', reason: expect.stringContaining('Try again in a minute') });
    expect(existsSync(file())).toBe(true);
    expect(actions()).toEqual([]);
  });

  it('busy at the lock: the reason is written on the rows too (F-L3)', async () => {
    db.nameBusy = true;
    const r = await run();
    expect(db.messages).toContain(r.reason);
  });

  it('B-L3: the dial-string pattern matches with or without a trailing slash, never a longer name', () => {
    const re = new RegExp(dialStringPattern('zz_gw'));
    expect(re.test('sofia/gateway/zz_gw/5551234')).toBe(true);
    expect(re.test('data="sofia/gateway/zz_gw"')).toBe(true);
    expect(re.test('sofia/gateway/zz_gw')).toBe(true);
    expect(re.test('sofia/gateway/zz_gw|sofia/gateway/b/1')).toBe(true);
    expect(re.test('sofia/gateway/zz_gw10/1')).toBe(false);
    expect(re.test('sofia/gateway/zz_gw-b/1')).toBe(false);
  });
});

describe('review round 2 (S2-L1, A2-L2)', () => {
  it('S2-L1: the backup name carries the database clock, not the backend clock', async () => {
    db.clockMs = 1234567890123;
    const seen = [];
    hooks.onInspect = (p) => { if (p.endsWith('.removed')) seen.push(path.basename(p)); };
    expect((await run()).runtime).toBe('removed');
    expect(seen).toEqual([expect.stringMatching(/^\.zz_gw\.xml\.1234567890123\.[0-9a-f]{12}\.removed$/)]);
  });

  it('A2-L2: a busy answer is written only where no reason is recorded yet; other outcomes always', async () => {
    db.nameBusy = true;
    await run();
    expect(db.messageSql.at(-1)).toMatch(/AND deploy_message IS NULL/);
    db.nameBusy = false;
    db.active = { id: 9, name: 'zz_gw' };
    await run();
    expect(db.messageSql.at(-1)).not.toMatch(/deploy_message IS NULL/);
  });
});

// ── 0-G2 Stage A: keyed fingerprints and encrypted-only passwords (plan §3, AC3) ─────────────────────────────
describe('0-G2: content proof with keyed fingerprints and encrypted passwords', () => {
  let config; let secretBox; let gp; let keyFile;
  const ids = { label: 'sip_gateways.password:v1', rowId: 7, tenantId: 3 };
  beforeEach(async () => {
    ({ config } = await import('../../config/index.js'));
    secretBox = await import('../../services/secretBox.js');
    gp = await import('../../services/gatewayPassword.js');
    keyFile = `${scratch}/test-gateway.key`;
    writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o400 });
    config.gatewaySecrets.keyFile = keyFile; secretBox.resetSecretBoxCache();
  });
  afterEach(() => { config.gatewaySecrets.keyFile = ''; secretBox.resetSecretBoxCache(); rmSync(keyFile, { force: true }); });

  it('a keyed deployed fingerprint (Stage B) matches the file (deployed_checksum)', async () => {
    useRow({ ...base, deployed_checksum: gp.keyedGatewayChecksum(generateGatewayXml(base)) });
    const r = await run();
    expect(r.runtime).toBe('removed');
    expect(db.audit.details.content_match).toBe('deployed_checksum');
  });

  it('a plain fingerprint from before the key still matches (Stage A)', async () => {
    useRow({ ...base });                                     // deployed_checksum = plain SHA-256
    expect((await run()).runtime).toBe('removed');
    expect(db.audit.details.content_match).toBe('deployed_checksum');
  });

  it('encrypted-only password with the key: the saved settings are compared as before (current_settings)', async () => {
    useRow({ ...base, password: null, password_enc: secretBox.encryptSecret(base.password, ids),
      deployed_checksum: checksumOf(generateGatewayXml({ ...base, host: '10.5.5.5' })) });
    const r = await run();
    expect(r.runtime).toBe('removed');
    expect(db.audit.details.content_match).toBe('current_settings');
  });

  it('key missing + encrypted-only: falls back to the stored fingerprint, never throws, logs a code only', async () => {
    const encRow = { ...base, password: null, password_enc: secretBox.encryptSecret(base.password, ids) };
    config.gatewaySecrets.keyFile = ''; secretBox.resetSecretBoxCache();
    useRow({ ...encRow });                                   // plain fingerprint of the file
    const r = await run();
    expect(r.runtime).toBe('removed');
    expect(db.audit.details.content_match).toBe('deployed_checksum');
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('GATEWAY_KEY_MISSING');
    expect(logged).not.toContain(base.password);
  });

  it('key missing + encrypted-only + a fingerprint that does not match: kept (no guess)', async () => {
    const encRow = { ...base, password: null, password_enc: secretBox.encryptSecret(base.password, ids),
      deployed_checksum: checksumOf(generateGatewayXml({ ...base, host: '10.5.5.5' })) };
    config.gatewaySecrets.keyFile = ''; secretBox.resetSecretBoxCache();
    useRow(encRow);
    const r = await run();
    expect(r.runtime).toBe('kept');
    expect(existsSync(file())).toBe(true);
  });
});

describe('PR-E: the removal moves the file aside and reloads inside the shared FreeSWITCH writer lock', () => {
  it('lock before the move, reloadxml and killgw inside it, released before the database release', async () => {
    const seen = [];
    eslCommand.mockImplementation((cmd) => {
      if (!cmd.startsWith('sofia status')) { seen.push([cmd, currentFsWriterGeneration()]); events.push(cmd); }
      return sofia.command(cmd);
    });
    const origPush = events.push.bind(events);
    events.push = (x) => { if (x === 'release') fakeLock.events.push('db-release'); return origPush(x); };
    try {
      const r = await run();
      expect(r.runtime).toBe('removed');
    } finally { delete events.push; }
    expect(seen.map(([c]) => c)).toEqual(['reloadxml', 'sofia profile external killgw zz_gw']);
    expect(seen.every(([, g]) => g === 1)).toBe(true);
    const e = fakeLock.events;
    expect(e[0]).toMatch(/^acquire:gateway removal:/);
    expect(e.indexOf('release:gateway removal')).toBeGreaterThan(-1);
    expect(e.indexOf('release:gateway removal')).toBeLessThan(e.indexOf('db-release'));
  });

  it('FS-CC holds the lock: the removal waits (nothing moved, no reload) and says why', async () => {
    fakeLock.busy = 'FreeSWITCH is being updated by FS-CC (queue export) since 10:00 UTC, so FS-ENRS changed nothing. Try again in a minute.';
    const r = await run();
    expect(r.runtime).not.toBe('removed');
    expect(JSON.stringify(r)).toContain('FS-CC (queue export)');
    expect(existsSync(file())).toBe(true);
    expect(backups()).toEqual([]);
    expect(actions()).toEqual([]);
  });
});
