/**
 * D-1 — an edited SIP gateway must really be applied in FreeSWITCH, and the deploy must never
 * remove a gateway FS-ENRS did not set up.
 * "rescan" alone ignores a gateway FreeSWITCH already has, so the deploy removes that one gateway
 * (killgw), waits for it to go, loads it again and only reports success when FreeSWITCH's live
 * settings match the saved gateway. FreeSWITCH is a fake that behaves like the real one (fixtures/fakeSofia.js).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import { createFakeSofia } from '../fixtures/fakeSofia.js';
import { generateGatewayXml } from '../../utils/gatewayXmlGenerator.js';

const dir = mkdtempSync(path.join(tmpdir(), 'gw-reload-'));
const ext = path.join(dir, 'external');
mkdirSync(ext, { recursive: true });

let row;                 // the gateway row deployGateway reads
let writeResult;         // what the (mocked) file writer reports
let sofia;
let db;                  // answers of the (mocked) database
const eslCommand = vi.fn((cmd) => sofia.command(cmd));
const updates = [];
const writes = [];
const events = [];       // order of the M1 mark, the file write and taking the mark back

function sqlAnswer(sql, params) {
  if (/^\s*SELECT \* FROM sip_gateways/.test(sql)) return { rows: [row] };
  if (/pg_try_advisory_xact_lock\(hashtext\('fs-enrs:gateway-reload'\)/.test(sql)) {
    db.profilePolls += 1;
    if (db.profileBusy || db.profilePolls <= db.profileBusyPolls) { db.onProfileBusy?.(db.profilePolls); return { rows: [{ ok: false }] }; }
    db.profileLocked = params[0]; return { rows: [{ ok: true }] };
  }
  if (/pg_try_advisory_xact_lock/.test(sql)) return { rows: [{ ok: db.lockFree }] };
  if (/lock_timeout|pg_advisory_xact_lock\(/.test(sql)) db.blockingLock = sql;   // never: a waiting deploy holds no connection
  if (/deleted_at IS NOT NULL AND last_deployed_at IS NOT NULL AND runtime_released_at IS NULL/.test(sql)) {   // R-8 (055)
    db.previousCalls += 1; db.previousParams = params; db.previousSql = sql;
    const held = typeof db.previousHeld === 'function' ? db.previousHeld(db.previousCalls) : db.previousHeld;
    return { rows: held ? [{ id: 98 }] : [] };
  }
  if (/FROM sip_gateways WHERE name_key = lower\(\$1::text COLLATE "C"\)/.test(sql)) return { rows: db.sameName ? [{ id: 99 }] : [] };
  if (/FROM ens_campaigns c/.test(sql)) return { rows: db.campaign ? [{ campaign_id: 5 }] : [] };
  if (/SET last_deployed_at = now\(\) WHERE id = \$1 AND last_deployed_at IS NULL RETURNING last_deployed_at::text AS mark/.test(sql)) {   // M1 mark
    events.push('mark'); return { rows: [{ mark: 'MARK' }] };
  }
  if (/SET last_deployed_at = NULL WHERE id = \$1 AND last_deployed_at = \$2::timestamptz/.test(sql)) {           // M1 taken back
    events.push(`unmark:${params[1]}`); return { rows: [] };
  }
  if (/^\s*UPDATE sip_gateways/.test(sql)) {
    updates.push(params);
    if (params[1] === 'success' && row) row.deployed_checksum = params[3];     // kept, as the database does
    return { rows: [] };
  }
  return { rows: [] };
}
vi.mock('../../db/pool.js', () => ({
  query: vi.fn(async (sql, params) => sqlAnswer(sql, params)),
  withTransaction: vi.fn(async (fn) => fn(vi.fn(async (sql, params) => sqlAnswer(sql, params)))),
}));
vi.mock('../../services/fsServerService.js', () => ({ deployRefusal: vi.fn(async () => null), SERVER_LOCK_SQL: '1' }));
vi.mock('../../services/gatewayFileWriter.js', () => ({
  writeGatewayFile: vi.fn(async (filePath, xml, opts = {}) => {
    const target = path.join(ext, path.basename(filePath));
    if (opts.requireExisting && !existsSync(target)) {
      throw Object.assign(new Error(opts.requireExisting.message),
        { status: 409, httpBody: { error: opts.requireExisting.message, code: opts.requireExisting.code } });
    }
    writes.push(target); events.push('write');
    writeFileSync(target, xml);     // what FreeSWITCH would read
    return { filePath, ...writeResult };
  }),
  // The real one reads the SIP profiles tree bounded and without following links (gatewayFileWriter
  // tests). Here: a file named "zz_unreadable.xml" stands for one that cannot be checked.
  otherFileDefinesGateway: vi.fn(async (dir, name, ownBase, { strict = true, report = {} } = {}) => {
    const files = readdirSync(ext).filter(f => f !== ownBase && f.endsWith('.xml'));
    const definer = files.find(f => new RegExp(`<gateway\\b[^>]*\\bname="${name}"`, 'i').test(readFileSync(path.join(ext, f), 'utf8')));
    if (definer) { report.definedIn = `${dir}/${definer}`; return 'defined'; }
    if (!files.includes('zz_unreadable.xml')) return false;
    (report.unchecked ??= []).push(`${dir}/zz_unreadable.xml`);
    return strict ? 'unchecked' : false;
  }),
}));
vi.mock('../../services/eslService.js', () => ({ eslCommand: (cmd) => eslCommand(cmd) }));
// PR-E: the shared FreeSWITCH writer lock waits on a real child process, which the fake timers here cannot drive;
// a recording double with the same session rules stands in (the real lock: unit/fsWriterLock.test.js).
vi.mock('../../services/fsWriterLock.js', () => import('../fixtures/fakeWriterLock.js'));

const { deployGateway, parseGatewayStatus, liveMatches, gatewayNameAllowed, UNREGISTER_SETTLE_MS, GATEWAY_LOAD_WAIT_MS, deployLimits } = await import('../../services/gatewayDeployment.js');
const { otherFileDefinesGateway } = await import('../../services/gatewayFileWriter.js');
const { logger } = await import('../../infrastructure/logger.js');
const { fakeLock, resetFakeLock, currentFsWriterGeneration } = await import('../fixtures/fakeWriterLock.js');

const base = { id: 7, name: 'zz_gw', type: 'generic_sip', host: '10.0.0.1', port: 5060, username: 'u1',
  password: 'pw-not-logged', register: true, caller_id_in_from: false, is_active: true };
// What FS-ENRS last verified FreeSWITCH runs (fix round 2): base was deployed and verified before.
// The file's "Generated:" time is not part of it.
const checksumOf = (gw) => createHash('sha256').update(generateGatewayXml(gw).replace(/^ {2}Generated: [^\n]*\n/m, '')).digest('hex');
base.deployed_checksum = checksumOf(base);

function loadInto(fake, gw) {
  writeFileSync(path.join(ext, `${gw.name}.xml`), generateGatewayXml(gw));
  return fake.rescanNow();
}
const cmds = () => eslCommand.mock.calls.map(c => c[0]);
const killed = () => cmds().some(c => c.includes('killgw'));
async function runWithTimers(p) {
  vi.useFakeTimers();
  const out = p.then(v => ({ v }), e => ({ e }));
  await vi.runAllTimersAsync();
  const r = await out;
  if (r.e) throw r.e;
  return r.v;
}

beforeEach(() => {
  rmSync(ext, { recursive: true, force: true }); mkdirSync(ext, { recursive: true });
  sofia = createFakeSofia(ext);
  eslCommand.mockReset(); eslCommand.mockImplementation((cmd) => sofia.command(cmd));
  updates.length = 0; writes.length = 0; events.length = 0;
  row = { ...base }; writeResult = { changed: true, existed: true };
  db = { lockFree: true, sameName: false, campaign: false, profilePolls: 0, profileBusyPolls: 0, previousHeld: false, previousCalls: 0 };
  resetFakeLock();
});
afterEach(() => { vi.useRealTimers(); });

describe('parseGatewayStatus / liveMatches / names', () => {
  it('reads the live values from "sofia status gateway" and never needs the password', async () => {
    await loadInto(sofia, base);
    const live = parseGatewayStatus(await sofia.command('sofia status gateway zz_gw'), 'zz_gw');
    expect(live).toMatchObject({ loaded: true, profile: 'external', proxy: 'sip:10.0.0.1:5060', username: 'u1', realm: '10.0.0.1', state: 'REGED' });
    expect(JSON.stringify(live)).not.toContain('pw-not-logged');
    expect(liveMatches(live, base)).toBe(true);
  });

  it('an unknown gateway, or another gateway\'s output, is not "loaded"', () => {
    expect(parseGatewayStatus('Invalid Gateway!\n', 'zz_gw').loaded).toBe(false);
    expect(parseGatewayStatus('Name    \tzz_gw_2\n', 'zz_gw').loaded).toBe(false);
    expect(parseGatewayStatus(undefined, 'zz_gw').loaded).toBe(false);
  });

  it('host, port, username, realm, register on/off and profile are compared', () => {
    const live = { loaded: true, profile: 'external', proxy: 'sip:10.0.0.1:5060', username: 'u1', realm: '10.0.0.1', state: 'REGED' };
    expect(liveMatches(live, base)).toBe(true);
    expect(liveMatches(live, { ...base, host: '10.0.0.2' })).toBe(false);
    expect(liveMatches(live, { ...base, port: 5080 })).toBe(false);
    expect(liveMatches(live, { ...base, username: 'u2' })).toBe(false);
    expect(liveMatches(live, { ...base, register: false })).toBe(false);
    expect(liveMatches({ ...live, profile: 'internal' }, base)).toBe(false);
    expect(liveMatches({ ...live, state: 'NOREG' }, { ...base, register: false })).toBe(true);
    expect(liveMatches({ ...live, username: 'zz_gw' }, { ...base, username: null })).toBe(true);   // generator default
    expect(liveMatches(live, { ...base, port: null })).toBe(true);
  });

  it('"_all_" (any case) and names outside the gateway name rule are not allowed', () => {
    for (const n of ['_all_', '_ALL_', '_All_', 'a b', 'a;b', '', 'x'.repeat(65), undefined]) expect(gatewayNameAllowed(n)).toBe(false);
    for (const n of ['zz_gw', 'carrier-1', '_all', 'all_']) expect(gatewayNameAllowed(n)).toBe(true);
  });
});

describe('deployGateway reload (D-1)', () => {
  it('a new gateway is loaded with reloadxml + rescan only (no killgw)', async () => {
    writeResult = { changed: true, existed: false };
    const res = await runWithTimers(deployGateway(7));
    expect(res).toMatchObject({ status: 'success', reloaded: true, verified: true, verify_message: null });
    expect(killed()).toBe(false);
    expect(sofia.loaded.get('zz_gw').proxy).toBe('10.0.0.1:5060');
  });

  it('an edited gateway is removed, then loaded again with the new settings', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3', port: 5099 };
    const res = await runWithTimers(deployGateway(7));
    expect(res).toMatchObject({ status: 'success', verified: true });
    expect(sofia.loaded.get('zz_gw')).toMatchObject({ proxy: '10.0.0.3:5099', realm: '10.0.0.3' });
    const c = cmds();
    expect(c.indexOf('sofia profile external killgw zz_gw')).toBeGreaterThan(-1);
    // audit F1: FreeSWITCH reads the XML first; only then is the gateway removed and loaded again
    expect(c.indexOf('reloadxml')).toBeLessThan(c.indexOf('sofia profile external killgw zz_gw'));
    expect(c.indexOf('sofia profile external killgw zz_gw')).toBeLessThan(c.indexOf('sofia profile external rescan'));
    expect(c.some(x => /profile external (restart|stop)/.test(x))).toBe(false);
    expect(updates.at(-1).slice(0, 3)).toEqual([7, 'success', null]);
    expect(updates.at(-1)[3]).toBe(checksumOf(row));    // fix round 2: recorded as what FreeSWITCH was verified to run
  });

  it('a registering gateway: the new one is loaded only after the old one had time to UN-REGISTER (review R2-1)', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    const at = {};
    eslCommand.mockImplementation((cmd) => { at[cmd.split(' ').slice(-2).join(' ')] ??= Date.now(); return sofia.command(cmd); });
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(at['external rescan'] - at['killgw zz_gw']).toBeGreaterThanOrEqual(UNREGISTER_SETTLE_MS);
  });

  it('a gateway that does not register is loaded again without that wait', async () => {
    const gw = { ...base, register: false };
    await loadInto(sofia, gw);
    row = { ...gw, host: '10.0.0.3' };
    const at = {};
    eslCommand.mockImplementation((cmd) => { at[cmd.split(' ').slice(-2).join(' ')] ??= Date.now(); return sofia.command(cmd); });
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(at['external rescan'] - at['killgw zz_gw']).toBeLessThan(UNREGISTER_SETTLE_MS);
  });

  it('without the fix FreeSWITCH would keep the old settings (the fake reproduces D-1)', async () => {
    await loadInto(sofia, base);
    writeFileSync(path.join(ext, 'zz_gw.xml'), generateGatewayXml({ ...base, host: '10.0.0.3' }));
    await sofia.command('reloadxml'); await sofia.command('sofia profile external rescan');
    expect(sofia.loaded.get('zz_gw').proxy).toBe('10.0.0.1:5060');
  });

  it('a password-only change (not visible in FreeSWITCH status) still re-registers the gateway', async () => {
    await loadInto(sofia, base);
    row = { ...base, password: 'new-pw' };
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(cmds()).toContain('sofia profile external killgw zz_gw');
    expect(sofia.loaded.get('zz_gw').password).toBe('new-pw');          // what FreeSWITCH really runs now
  });

  it('an unchanged, correctly loaded gateway is not dropped', async () => {
    await loadInto(sofia, base);
    writeResult = { changed: false, existed: true };
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(killed()).toBe(false);
  });

  it('an unchanged file whose gateway FreeSWITCH runs with old settings (left by D-1) is refreshed', async () => {
    await loadInto(sofia, { ...base, host: '10.0.0.9' });
    writeResult = { changed: false, existed: true };
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(cmds()).toContain('sofia profile external killgw zz_gw');
    expect(sofia.loaded.get('zz_gw').proxy).toBe('10.0.0.1:5060');
  });

  it('a gateway FreeSWITCH is slow to remove: still loaded again, or a plain message — never left missing silently', async () => {
    sofia = createFakeSofia(ext, { killDelay: 1e9 });
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    const res = await runWithTimers(deployGateway(7));
    expect(res).toMatchObject({ status: 'failed', reloaded: true, verified: false });
    expect(res.verify_message).toMatch(/had not finished removing the old gateway "zz_gw", so the new settings are not applied yet\. Deploy again in a minute/);
    expect(updates.at(-1).slice(0, 3)).toEqual([7, 'failed', res.verify_message]);
    expect(row.deployed_checksum).toBe(checksumOf(base));    // not recorded as applied
    expect(cmds()).toContain('sofia profile external rescan');
  });

  it('slow removal + a password-only edit (invisible in "sofia status"): failed, never a silent success (QA F1)', async () => {
    sofia = createFakeSofia(ext, { killDelay: 1e9 });
    await loadInto(sofia, base);
    row = { ...base, password: 'new-pw' };
    const res = await runWithTimers(deployGateway(7));
    expect(res).toMatchObject({ status: 'failed', verified: false });
    expect(res.verify_message).toMatch(/new settings are not applied yet/);
  });

  it('a registering gateway FreeSWITCH reports as failed is re-registered even if its file did not change (QA F3)', async () => {
    await loadInto(sofia, base);
    sofia.loaded.get('zz_gw').register = true;
    const real = sofia.command;
    sofia.command = async (cmd) => (await real(cmd)).replace('State   \tREGED', 'State   \tFAIL_WAIT');
    writeResult = { changed: false, existed: true };
    const res = await runWithTimers(deployGateway(7));
    expect(cmds()).toContain('sofia profile external killgw zz_gw');
    expect(res.status).toBe('success');            // FAIL_WAIT is still "register on"
  });

  it('a gateway removed only after the first rescan is loaded by a second rescan, after the un-REGISTER wait', async () => {
    sofia = createFakeSofia(ext, { killDelay: 60 });      // gone after ~60 status checks (> the 10 s removal wait)
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    const rescans = [];
    eslCommand.mockImplementation((cmd) => { if (cmd.endsWith(' rescan')) rescans.push(Date.now()); return sofia.command(cmd); });
    const res = await runWithTimers(deployGateway(7));
    // the old gateway went only during the first wait: its UN-REGISTER gets the 3 s too (review N1)
    expect(rescans[1] - rescans[0]).toBeGreaterThanOrEqual(GATEWAY_LOAD_WAIT_MS + UNREGISTER_SETTLE_MS);
    expect(res).toMatchObject({ status: 'success', verified: true });           // QA round 2: no "either" outcome
    expect(cmds().filter(c => c === 'sofia profile external rescan')).toHaveLength(2);
    expect(sofia.loaded.get('zz_gw').proxy).toBe('10.0.0.3:5060');
  });

  it('a gateway that is removed but does not come back: failed, says so', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    const real = sofia.command;
    sofia.command = async (cmd) => (cmd === 'sofia profile external rescan' ? '+OK scan complete' : real(cmd));
    const res = await runWithTimers(deployGateway(7));
    expect(res.status).toBe('failed');
    expect(res.verify_message).toMatch(/removed the old gateway "zz_gw" but did not load the new settings/);
    expect(cmds().filter(c => c === 'sofia profile external rescan').length).toBe(2);   // tried twice
  });

  it('the killgw times out (FreeSWITCH may still have run it): the rescan still runs, and the message says so', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    eslCommand.mockImplementation(async (cmd) => {
      if (cmd.includes('killgw')) { await sofia.command(cmd); throw new Error('ESL bgapi timeout'); }
      return sofia.command(cmd);
    });
    const res = await runWithTimers(deployGateway(7));
    expect(res).toMatchObject({ status: 'failed', reloaded: false });
    expect(res.reload_error).toBe('FreeSWITCH did not answer during the deploy. The gateway "zz_gw" may have been removed ' +
      'from FreeSWITCH, so calls through it can fail: deploy again now to load it.');      // plain words, no ESL text
    expect(cmds()).toContain('sofia profile external rescan');
  });

  it('review R6: the lock lost after killgw → the rescan is refused, and the message names the lock loss and says to deploy again', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    eslCommand.mockImplementation(async (cmd) => {
      const out = await sofia.command(cmd);
      if (cmd.includes('killgw')) fakeLock.lost = 'fence_changed';          // FS-CC took over right after the killgw
      return out;
    });
    const res = await runWithTimers(deployGateway(7));
    expect(res).toMatchObject({ status: 'failed', reloaded: false });
    expect(res.reload_error).toBe('FS-ENRS lost the FreeSWITCH writer lock during the deploy (another program is changing FreeSWITCH), so it stopped ' +
      'after removing the gateway "zz_gw" from FreeSWITCH and before loading it again, so calls through it can fail: deploy again now to load it.');
    expect(res.reload_error).not.toMatch(/did not answer/);
    expect(cmds()).not.toContain('sofia profile external rescan');           // a displaced owner sends nothing more
  });

  it('review R6: the lock lost before the killgw → nothing removed, the message says so', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    eslCommand.mockImplementation(async (cmd) => {
      const out = await sofia.command(cmd);
      if (cmd === 'reloadxml') fakeLock.lost = 'fence_changed';
      return out;
    });
    const res = await runWithTimers(deployGateway(7));
    expect(res.reload_error).toMatch(/lost the FreeSWITCH writer lock .* before FreeSWITCH loaded the new settings of gateway "zz_gw"\. Deploy again in a minute\./);
    expect(cmds().some((c) => c.includes('killgw'))).toBe(false);
  });

  it('a status error after the rescan does not fail the deploy: it keeps looking (failure recovery)', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    let rescanned = false; let errors = 0;
    eslCommand.mockImplementation(async (cmd) => {
      if (cmd.endsWith('rescan')) rescanned = true;
      if (rescanned && cmd.startsWith('sofia status') && errors < 2) { errors++; throw new Error('ESL bgapi timeout'); }
      return sofia.command(cmd);
    });
    const res = await runWithTimers(deployGateway(7));
    expect(errors).toBe(2);
    expect(res).toMatchObject({ status: 'success', verified: true });
  });
});

describe('audit F1: a failed FreeSWITCH XML reload is never reported as success', () => {
  it('reloadxml reports an XML error ("+OK [[error near line …]", as FreeSWITCH does): nothing removed, the gateway is kept, failed', async () => {
    await loadInto(sofia, base);
    row = { ...base, password: 'new-pw' };                 // password-only: "sofia status" cannot show it
    writeResult = { changed: true, existed: true };
    sofia.state.reloadFails = true;
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const res = await runWithTimers(deployGateway(7));
      expect(res).toMatchObject({ status: 'failed', reloaded: false, verified: false });
      expect(res.reload_error).toMatch(/could not read its configuration .*The running gateway "zz_gw" was left unchanged\./);
      expect(JSON.stringify(res)).not.toMatch(/line 147|profiles>/);   // no raw server XML text for the admin, not in verify_detail either
      expect(warn.mock.calls.find(([meta]) => meta?.reloadxml)?.[0].reloadxml).toMatch(/error near line 147/);   // it is in the server log
    } finally { warn.mockRestore(); }
    expect(killed()).toBe(false);
    expect(cmds()).not.toContain('sofia profile external rescan');
    expect(sofia.loaded.get('zz_gw')).toMatchObject({ proxy: '10.0.0.1:5060', password: 'pw-not-logged' });   // still running, unchanged
    expect(updates.at(-1).slice(0, 2)).toEqual([7, 'failed']);
    expect(row.deployed_checksum).toBe(checksumOf(base));   // not recorded as applied
  });

  it('the same for an edited host (a visible change), and for a new gateway (review L2)', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    sofia.state.reloadFails = true;
    const edited = await runWithTimers(deployGateway(7));
    expect(edited).toMatchObject({ status: 'failed', reloaded: false });
    expect(edited.reload_error).toMatch(/The running gateway "zz_gw" was left unchanged\./);
    expect(killed()).toBe(false);
    expect(sofia.loaded.get('zz_gw').proxy).toBe('10.0.0.1:5060');
    sofia.loaded.clear();                                  // a new gateway: FreeSWITCH does not run it
    writeResult = { changed: true, existed: false };
    const fresh = await runWithTimers(deployGateway(7));
    expect(fresh.status).toBe('failed');
    expect(fresh.reload_error).toMatch(/The gateway "zz_gw" was not loaded\. Ask the server operator to fix the file/);
    expect(sofia.loaded.has('zz_gw')).toBe(false);
    expect(killed()).toBe(false);
  });

  it('without the F1 check a password-only edit would look applied (the fake keeps the previous XML)', async () => {
    await loadInto(sofia, base);
    sofia.state.reloadFails = true;
    await sofia.command('reloadxml');
    await sofia.command('sofia profile external killgw zz_gw');
    for (let i = 0; i < 3; i++) await sofia.command('sofia status gateway zz_gw');
    await sofia.command('sofia profile external rescan');
    expect(liveMatches(parseGatewayStatus(await sofia.command('sofia status gateway zz_gw'), 'zz_gw'), base)).toBe(true);
  });

  it('only "+OK [Success]" counts as a good XML reload; "-ERR", empty and other "+OK [..]" answers stop before any change (review L1)', async () => {
    await loadInto(sofia, base);
    row = { ...base, password: 'new-pw' };
    for (const answer of ['-ERR [no]\n', '', '+OK\n', '+OK [[error near line 1]]\n', '+OK [Success] and more\n']) {
      eslCommand.mockReset(); eslCommand.mockImplementation(async (cmd) => (cmd === 'reloadxml' ? answer : sofia.command(cmd)));
      const res = await runWithTimers(deployGateway(7));
      expect(res.status, JSON.stringify(answer)).toBe('failed');
      expect(res.reload_error, JSON.stringify(answer)).toMatch(/could not read its configuration/);
      expect(killed(), JSON.stringify(answer)).toBe(false);
    }
    eslCommand.mockReset(); eslCommand.mockImplementation((cmd) => sofia.command(cmd));
    expect(await runWithTimers(deployGateway(7))).toMatchObject({ status: 'success', verified: true });
    expect(sofia.loaded.get('zz_gw').password).toBe('new-pw');
  });

  it('the deploy after such a failure still re-registers, although the file already holds the edit (fix round 2, H1)', async () => {
    await loadInto(sofia, base);
    row = { ...base, password: 'new-pw' };
    sofia.state.reloadFails = true;
    expect((await runWithTimers(deployGateway(7))).status).toBe('failed');
    sofia.state.reloadFails = false;                         // the server operator fixed the other file
    writeResult = { changed: false, existed: true };         // the failed deploy wrote this content already
    eslCommand.mockClear();
    expect(await runWithTimers(deployGateway(7))).toMatchObject({ status: 'success', verified: true });
    expect(cmds()).toContain('sofia profile external killgw zz_gw');
    expect(sofia.loaded.get('zz_gw').password).toBe('new-pw');
    expect(row.deployed_checksum).toBe(checksumOf(row));
    eslCommand.mockClear();                                  // verified now: the next deploy leaves it alone
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(killed()).toBe(false);
  });

  it('the same after a reload that timed out, for a caller-ID-in-From change (fix round 2, H1)', async () => {
    await loadInto(sofia, base);
    row = { ...base, caller_id_in_from: true };
    eslCommand.mockImplementation(async (cmd) => { if (cmd === 'reloadxml') throw new Error('ESL bgapi timeout'); return sofia.command(cmd); });
    expect((await runWithTimers(deployGateway(7))).status).toBe('failed');
    eslCommand.mockReset(); eslCommand.mockImplementation((cmd) => sofia.command(cmd));
    writeResult = { changed: false, existed: true };
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(cmds()).toContain('sofia profile external killgw zz_gw');
    expect(sofia.loaded.get('zz_gw').callerIdInFrom).toBe(true);
  });

  it('a gateway deployed by an earlier FS-ENRS version (nothing recorded as verified) is re-registered once', async () => {
    await loadInto(sofia, base);
    row = { ...base, deployed_checksum: null };
    writeResult = { changed: false, existed: true };
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(killed()).toBe(true);
    eslCommand.mockClear();
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(killed()).toBe(false);
  });
});

describe('audit F3: one gateway reload per SIP profile at a time', () => {
  it('every deploy takes the external profile lock, and no deploy waits inside the database (fix round 2)', async () => {
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(db.profileLocked).toBe('external');
    expect(db.blockingLock).toBeUndefined();               // try-locks only: a waiting deploy holds no connection
    expect(deployLimits.profileWaitMs).toBeLessThanOrEqual(60000);
    expect(deployLimits.maxWaiting).toBeGreaterThan(0);
  });

  it('the profile is busy for a while: the deploy waits its turn, then runs', async () => {
    db.profileBusyPolls = 3;
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(db.profilePolls).toBe(4);
  });

  it('the profile stays busy longer than the wait: refused with the gateway\'s name, nothing written, FreeSWITCH not asked', async () => {
    db.profileBusy = true;
    const err = await runWithTimers(deployGateway(7)).catch(e => e);
    expect(err).toMatchObject({ status: 409, httpBody: { code: 'GATEWAY_DEPLOY_RUNNING' } });
    expect(err.httpBody.error).toMatch(/^Gateway "zz_gw" was not deployed: FreeSWITCH is still applying another gateway change\. Nothing was changed\./);
    expect(db.profilePolls).toBeGreaterThan(deployLimits.profileWaitMs / 500);   // it kept trying during the wait
    expect(eslCommand).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('more deploys waiting than allowed: the extra one is refused at once; the waiting one runs and gives its place back', async () => {
    const saved = deployLimits.maxWaiting;
    deployLimits.maxWaiting = 1;
    db.profileBusyPolls = 6;
    try {
      vi.useFakeTimers();
      const t0 = Date.now();
      const stamp = (p) => p.then(v => ({ v, at: Date.now() }), e => ({ e, at: Date.now() }));
      const both = Promise.all([stamp(deployGateway(7)), stamp(deployGateway(7))]);
      await vi.runAllTimersAsync();
      const results = await both;
      const refused = results.filter(r => r.e);
      expect(refused).toHaveLength(1);
      expect(refused[0].e.httpBody).toMatchObject({ code: 'GATEWAY_DEPLOY_RUNNING' });
      expect(refused[0].at).toBe(t0);                        // at once, not after the wait
      expect(results.find(r => r.v).v.status).toBe('success');
      db.profileBusyPolls = db.profilePolls + 2;           // busy again: a new deploy may wait (the place was given back)
      expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    } finally { deployLimits.maxWaiting = saved; }
  });

  it('switched off while it waited: refused when its turn comes, nothing written (G16, security L1)', async () => {
    db.profileBusyPolls = 2;
    db.onProfileBusy = () => { row.is_active = false; };
    await expect(runWithTimers(deployGateway(7))).rejects.toMatchObject({ httpBody: { code: 'GATEWAY_INACTIVE' } });
    expect(writes).toEqual([]);
    expect(eslCommand).not.toHaveBeenCalled();
  });

  it('renamed while it waited: refused, nothing written', async () => {
    db.profileBusyPolls = 1;
    db.onProfileBusy = () => { row = { ...row, name: 'zz_gw_new' }; };
    const err = await runWithTimers(deployGateway(7)).catch(e => e);
    expect(err.httpBody).toMatchObject({ code: 'GATEWAY_DEPLOY_RUNNING' });
    expect(err.httpBody.error).toMatch(/"zz_gw" was renamed while it waited/);
    expect(writes).toEqual([]);
  });
});

describe('audit F2: the other-file check is strict when a gateway could be removed', () => {
  it('strict when FreeSWITCH runs the gateway, not strict for one it does not run; when it cannot be asked nothing is checked or written', async () => {
    const strictOf = () => otherFileDefinesGateway.mock.calls.at(-1)[3].strict;
    await loadInto(sofia, base);
    await runWithTimers(deployGateway(7));
    expect(strictOf()).toBe(true);
    sofia.loaded.clear();
    writeResult = { changed: true, existed: false };
    await runWithTimers(deployGateway(7));
    expect(strictOf()).toBe(false);
    otherFileDefinesGateway.mockClear(); writes.length = 0;
    eslCommand.mockImplementation(async (cmd) => { if (cmd.startsWith('sofia status')) throw new Error('ESL not connected'); return sofia.command(cmd); });
    await expect(runWithTimers(deployGateway(7))).rejects.toMatchObject({ httpBody: { code: 'FREESWITCH_NOT_ANSWERING' } });
    expect(otherFileDefinesGateway).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('a running gateway and a file that cannot be checked: refused with its own message, never removed; the server log names the entry', async () => {
    await loadInto(sofia, base);
    writeFileSync(path.join(ext, 'zz_unreadable.xml'), '<include/>');
    row = { ...base, host: '10.0.0.3' };
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const err = await runWithTimers(deployGateway(7)).catch(e => e);
      expect(err.httpBody).toMatchObject({ code: 'GATEWAY_NAME_IN_USE' });
      expect(err.httpBody.error).toMatch(/cannot be checked/);
      expect(err.httpBody.error).not.toMatch(/zz_unreadable/);           // the admin's message names no server file
      expect(warn.mock.calls.find(([, msg]) => /cannot be checked/.test(msg))?.[0])
        .toMatchObject({ gateway: 'zz_gw', gatewayId: 7, entry: expect.stringMatching(/zz_unreadable\.xml$/) });
    } finally { warn.mockRestore(); }
    expect(killed()).toBe(false);
    expect(writes).toEqual([]);
  });

  it('a first deploy (FreeSWITCH does not run it) is not blocked by a file that cannot be checked, but it is logged', async () => {
    writeFileSync(path.join(ext, 'zz_unreadable.xml'), '<include/>');
    writeResult = { changed: true, existed: false };
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});      // the platform logger (governance O-2)
    try {
      expect((await runWithTimers(deployGateway(7))).status).toBe('success');
      const logged = warn.mock.calls.filter(([, msg]) => /could not be checked were skipped/.test(msg));
      expect(logged).toHaveLength(1);
      expect(logged[0][0]).toMatchObject({ gateway: 'zz_gw', gatewayId: 7, count: 1 });
      expect(logged[0][0].entries).toEqual([expect.stringMatching(/zz_unreadable\.xml$/)]);
    } finally { warn.mockRestore(); }
  });

  it('a gateway defined with other attributes first (<gateway id=… name=…>) counts; the server log names the file', async () => {
    await loadInto(sofia, base);
    writeFileSync(path.join(ext, 'carrier.xml'), '<include><gateway id="1" name="zz_gw"/></include>');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await expect(runWithTimers(deployGateway(7))).rejects.toMatchObject({ httpBody: { code: 'GATEWAY_NAME_IN_USE' } });
      expect(warn.mock.calls.find(([, msg]) => /another SIP profile file defines/.test(msg))?.[0].file).toMatch(/carrier\.xml$/);
    } finally { warn.mockRestore(); }
    expect(killed()).toBe(false);
  });

  it('FreeSWITCH not reachable: refused with nothing written and nothing removed (fix round 2, M1)', async () => {
    eslCommand.mockRejectedValue(new Error('ESL not connected'));
    const err = await runWithTimers(deployGateway(7)).catch(e => e);
    expect(err).toMatchObject({ status: 409, httpBody: { code: 'FREESWITCH_NOT_ANSWERING' } });
    expect(err.httpBody.error).toMatch(/could not ask FreeSWITCH whether it runs a gateway named "zz_gw", so nothing was changed/);
    expect(err.httpBody.error).not.toMatch(/ESL/);
    expect(writes).toEqual([]);
    expect(killed()).toBe(false);
    expect(updates.at(-1)).toEqual([7, err.httpBody.error]);           // kept on the gateway (refused)
  });

  it('the password is never sent to FreeSWITCH commands or put in the result', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    const res = await runWithTimers(deployGateway(7));
    expect(cmds().join('\n')).not.toContain('pw-not-logged');
    expect(JSON.stringify(res)).not.toContain('pw-not-logged');
  });
});

describe('the deploy never touches a gateway FS-ENRS did not set up (review B1/B2/F1)', () => {
  it('"_all_" is refused before anything is written or sent', async () => {
    row = { ...base, name: '_ALL_' };
    await expect(deployGateway(7)).rejects.toMatchObject({ status: 409, httpBody: { code: 'GATEWAY_NAME_NOT_ALLOWED' } });
    expect(eslCommand).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('a gateway with this name in another SIP profile: refused, left running, no file', async () => {
    sofia.addForeign('zz_gw', { profile: 'internal' });
    await expect(deployGateway(7)).rejects.toMatchObject({ status: 409, httpBody: { code: 'GATEWAY_NAME_IN_USE' } });
    expect(killed()).toBe(false);
    expect(writes).toEqual([]);
    expect(sofia.loaded.get('zz_gw').profile).toBe('internal');
    expect(updates.at(-1)[1]).toMatch(/SIP profile "internal", which FS-ENRS does not manage/);
  });

  it('a customer gateway with this name in the external profile (no FS-ENRS file): refused, left running, no file', async () => {
    sofia.addForeign('zz_gw', { profile: 'external' });
    await expect(deployGateway(7)).rejects.toMatchObject({ status: 409, httpBody: { code: 'GATEWAY_NAME_IN_USE' } });
    expect(killed()).toBe(false);
    expect(existsSync(path.join(ext, 'zz_gw.xml'))).toBe(false);
    expect(sofia.loaded.get('zz_gw').username).toBe('theirs');
  });

  it('another gateway row with the same name (e.g. another tenant): refused before writing', async () => {
    await loadInto(sofia, base);
    db.sameName = true;
    row = { ...base, host: '10.0.0.3' };
    await expect(deployGateway(7)).rejects.toMatchObject({ httpBody: { code: 'GATEWAY_NAME_IN_USE' } });
    expect(killed()).toBe(false);
    expect(writes).toEqual([]);
    expect(sofia.loaded.get('zz_gw').proxy).toBe('10.0.0.1:5060');
  });

  it('an ENS campaign calling through the gateway: refused, gateway not re-registered', async () => {
    await loadInto(sofia, base);
    db.campaign = true;
    row = { ...base, host: '10.0.0.3' };
    await expect(deployGateway(7)).rejects.toMatchObject({ httpBody: { code: 'GATEWAY_IN_USE' } });
    expect(killed()).toBe(false);
    expect(writes).toEqual([]);
  });

  it('a campaign does not block deploying a gateway FreeSWITCH does not run yet', async () => {
    db.campaign = true;
    writeResult = { changed: true, existed: false };
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
  });

  it('the FS-ENRS file and a customer file both define the name: refused, the running gateway is never removed (security SF-1)', async () => {
    await loadInto(sofia, base);
    writeFileSync(path.join(ext, 'carrier.xml'), '<include><gateway name="zz_gw"><param name="proxy" value="10.9.9.9"/></gateway></include>\n');
    row = { ...base, host: '10.0.0.3' };
    await expect(runWithTimers(deployGateway(7))).rejects.toMatchObject({ status: 409, httpBody: { code: 'GATEWAY_NAME_IN_USE' } });
    expect(killed()).toBe(false);
    expect(writes).toEqual([]);
  });

  it('first deploy, a customer file defines the name but FreeSWITCH has not loaded it: refused, nothing written (review R3-2)', async () => {
    writeFileSync(path.join(ext, 'carrier.xml'), '<include><gateway name="zz_gw"/></include>\n');
    writeResult = { changed: true, existed: false };
    await expect(runWithTimers(deployGateway(7))).rejects.toMatchObject({ httpBody: { code: 'GATEWAY_NAME_IN_USE' } });
    expect(writes).toEqual([]);
  });

  it('FreeSWITCH cannot be asked and a customer file defines the name: refused, nothing written (review R2-3, fix round 2)', async () => {
    writeFileSync(path.join(ext, 'carrier.xml'), '<include><gateway name="zz_gw"/></include>\n');
    eslCommand.mockImplementation(async () => { throw new Error('ESL not connected'); });
    await expect(runWithTimers(deployGateway(7))).rejects.toMatchObject({ httpBody: { code: 'FREESWITCH_NOT_ANSWERING' } });
    expect(writes).toEqual([]);
  });

  it('a second deploy of the same gateway while one runs: refused (one at a time)', async () => {
    db.lockFree = false;
    await expect(deployGateway(7)).rejects.toMatchObject({ httpBody: { code: 'GATEWAY_DEPLOY_RUNNING' } });
    expect(eslCommand).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });
});

describe('fix round 2: FreeSWITCH must answer before anything is written; a failed killgw still waits', () => {
  it('the status question fails twice (later ones would work): refused, nothing written, the running gateway unchanged (M1)', async () => {
    await loadInto(sofia, base);
    row = { ...base, password: 'new-pw' };
    let n = 0;
    eslCommand.mockImplementation(async (cmd) => { if (cmd.startsWith('sofia status') && n++ < 2) throw new Error('ESL bgapi timeout'); return sofia.command(cmd); });
    await expect(runWithTimers(deployGateway(7))).rejects.toMatchObject({ httpBody: { code: 'FREESWITCH_NOT_ANSWERING' } });
    expect(writes).toEqual([]);
    expect(cmds().some(c => c === 'reloadxml' || c.includes('killgw'))).toBe(false);
    expect(sofia.loaded.get('zz_gw').password).toBe('pw-not-logged');
  });

  it('one unanswered status question is asked again; the deploy then goes on and applies the edit', async () => {
    await loadInto(sofia, base);
    row = { ...base, password: 'new-pw' };
    let n = 0;
    eslCommand.mockImplementation(async (cmd) => { if (cmd.startsWith('sofia status') && n++ < 1) throw new Error('ESL bgapi timeout'); return sofia.command(cmd); });
    expect(await runWithTimers(deployGateway(7))).toMatchObject({ status: 'success', verified: true });
    expect(sofia.loaded.get('zz_gw').password).toBe('new-pw');
  });

  it('a killgw that fails: the removal wait and the 3 s un-REGISTER wait still come before the rescan (review R2-1)', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    const at = {};
    eslCommand.mockImplementation(async (cmd) => {
      at[cmd.split(' ').slice(-2).join(' ')] ??= Date.now();
      if (cmd.includes('killgw')) { await sofia.command(cmd); throw new Error('ESL bgapi timeout'); }
      return sofia.command(cmd);
    });
    expect((await runWithTimers(deployGateway(7))).status).toBe('failed');
    expect(at['external rescan'] - at['killgw zz_gw']).toBeGreaterThanOrEqual(UNREGISTER_SETTLE_MS);
  });
});

// T24 — migration 055, rule R-8 (owner decision 2026-12-24): while a deleted gateway of the same name still holds it
// (deployed, not released by D-2), the deploy is refused before any FreeSWITCH command and before any file write.
describe('T24: R-8 — a deleted gateway still on the server blocks the deploy of its re-created name', () => {
  const R8 = { status: 409, httpBody: { code: 'PREVIOUS_GATEWAY_STILL_ON_SERVER' } };

  it('refused before FreeSWITCH is asked anything: no command, no file, refusal recorded', async () => {
    await loadInto(sofia, base);
    db.previousHeld = true;
    row = { ...base, host: '10.0.0.3' };
    const err = await deployGateway(7).catch(e => e);
    expect(err).toMatchObject(R8);
    expect(err.httpBody.error).toMatch(/A deleted gateway named "zz_gw" is still set up on FreeSWITCH/);
    expect(eslCommand).not.toHaveBeenCalled();                       // not even "sofia status"
    expect(writes).toEqual([]);
    expect(sofia.loaded.get('zz_gw').proxy).toBe('10.0.0.1:5060');   // the old gateway keeps running
    expect(updates.at(-1)).toEqual([7, err.httpBody.error]);          // deploy_state 'refused' + message
    expect(db.previousParams).toEqual(['zz_gw', 7]);                  // by name key, excluding the gateway itself
  });

  it('checked again under the server lock right before the write: no write, no reload, no removal', async () => {
    await loadInto(sofia, base);
    db.previousHeld = (n) => n >= 2;                                  // appears between the two checks
    row = { ...base, host: '10.0.0.3' };
    await expect(deployGateway(7)).rejects.toMatchObject(R8);
    expect(writes).toEqual([]);
    const sent = eslCommand.mock.calls.map(c => c[0]);
    expect(sent.every(c => c.startsWith('sofia status'))).toBe(true);  // only the read-only question
    expect(killed()).toBe(false);
  });

  it('a repeated deploy is refused the same way; once released (D-2) the deploy proceeds normally', async () => {
    db.previousHeld = true;
    await expect(deployGateway(7)).rejects.toMatchObject(R8);
    await expect(deployGateway(7)).rejects.toMatchObject(R8);         // locks were let go: not "busy"
    db.previousHeld = false;
    writeResult = { changed: true, existed: false };
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
  });

  it('an active gateway of the same name still gives GATEWAY_NAME_IN_USE (unchanged)', async () => {
    await loadInto(sofia, base);
    db.sameName = true;
    await expect(deployGateway(7)).rejects.toMatchObject({ httpBody: { code: 'GATEWAY_NAME_IN_USE' } });
    expect(writes).toEqual([]);
  });
});

describe('T24 (review fixes): R-8 query, FreeSWITCH down, and the M1 "file may exist" mark', () => {
  const R8 = { status: 409, httpBody: { code: 'PREVIOUS_GATEWAY_STILL_ON_SERVER' } };

  it('the R-8 query excludes the gateway itself and only counts a deleted gateway deployed at or after this one (H1)', async () => {
    db.previousHeld = true;
    await expect(deployGateway(7)).rejects.toMatchObject(R8);
    expect(db.previousSql).toMatch(/id <> \$2/);
    expect(db.previousSql).toMatch(/last_deployed_at >= COALESCE\(\(SELECT g\.last_deployed_at FROM sip_gateways g WHERE g\.id = \$2\), '-infinity'::timestamptz\)/);
    expect(db.previousSql).toMatch(/runtime_released_at IS NULL/);
  });

  it('FreeSWITCH not answering does not matter: R-8 answers first and nothing is sent', async () => {
    db.previousHeld = true;
    eslCommand.mockImplementation(async () => { throw new Error('ESL not connected'); });
    await expect(deployGateway(7)).rejects.toMatchObject(R8);
    expect(eslCommand).not.toHaveBeenCalled();
  });

  it('M1: a first deploy marks the gateway (committed) before the file is written', async () => {
    row = { ...base, last_deployed_at: null };
    writeResult = { changed: true, existed: false };
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(events).toEqual(['mark', 'write']);
  });

  it('M1: a gateway deployed before is not marked again', async () => {
    row = { ...base, last_deployed_at: '2026-12-01T00:00:00Z' };
    writeResult = { changed: true, existed: false };
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(events).toEqual(['write']);
  });

  it('M1: when the file writer refuses (nothing written) the mark is taken back', async () => {
    row = { ...base, last_deployed_at: null };
    const { writeGatewayFile } = await import('../../services/gatewayFileWriter.js');
    writeGatewayFile.mockImplementationOnce(async () => {
      throw Object.assign(new Error('folder'), { status: 409, httpBody: { error: 'folder not ready', code: 'PROFILE_FOLDER_NOT_READY' } });
    });
    await expect(deployGateway(7)).rejects.toMatchObject({ status: 409, httpBody: { code: 'PROFILE_FOLDER_NOT_READY' } });
    expect(events).toEqual(['mark', 'unmark:MARK']);
  });

  it('M1: an unexpected writer error keeps the mark (a file may exist)', async () => {
    row = { ...base, last_deployed_at: null };
    const { writeGatewayFile } = await import('../../services/gatewayFileWriter.js');
    writeGatewayFile.mockImplementationOnce(async () => { throw new Error('EIO'); });
    await expect(deployGateway(7)).rejects.toThrow('EIO');
    expect(events).toEqual(['mark']);
  });
});

// ── 0-G2 Stage A: encrypted trunk passwords (plan §3 "Missing or wrong key", AC2, AC5) ─────────────────────
describe('0-G2: deploy with encrypted trunk passwords', () => {
  let config; let secretBox; let keyFile;
  const ids = { label: 'sip_gateways.password:v1', rowId: 7, tenantId: 3 };
  beforeEach(async () => {
    ({ config } = await import('../../config/index.js'));
    secretBox = await import('../../services/secretBox.js');
    keyFile = path.join(dir, 'test-gateway.key');
    writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o400 });
    config.gatewaySecrets.keyFile = keyFile; config.gatewaySecrets.oldKeyFile = ''; secretBox.resetSecretBoxCache();
  });
  afterEach(() => { config.gatewaySecrets.keyFile = ''; secretBox.resetSecretBoxCache(); rmSync(keyFile, { force: true }); });
  const encOnly = () => ({ ...base, tenant_id: 3, password: null, password_enc: secretBox.encryptSecret(base.password, ids) });

  it('key missing + password only encrypted: refused before FreeSWITCH is asked and before any file write', async () => {
    row = encOnly();
    config.gatewaySecrets.keyFile = ''; secretBox.resetSecretBoxCache();
    const err = await runWithTimers(deployGateway(7)).catch(e => e);
    expect(err).toMatchObject({ status: 409, httpBody: { code: 'GATEWAY_KEY_MISSING',
      error: 'Trunk passwords cannot be read: the encryption key is missing. Gateways already loaded keep working.' } });
    expect(writes).toEqual([]);
    expect(events).toEqual([]);                              // not even the M1 mark
    expect(cmds()).toEqual([]);                              // FreeSWITCH not asked
    expect(updates.at(-1)).toEqual([7, err.httpBody.error]); // kept on the row as a refusal
  });

  it('a password encrypted for another row (copied value) is refused the same way, nothing written', async () => {
    row = { ...encOnly(), password_enc: secretBox.encryptSecret(base.password, { ...ids, rowId: 8 }) };
    const err = await runWithTimers(deployGateway(7)).catch(e => e);
    expect(err).toMatchObject({ status: 409, httpBody: { code: 'GATEWAY_SECRET_UNREADABLE' } });
    expect(writes).toEqual([]);
    expect(JSON.stringify(err.httpBody)).not.toContain(base.password);
  });

  it('key missing but the plain password is there (Stage A): deploys exactly as before, plain fingerprint', async () => {
    row = { ...base, password_enc: 'v1:deadbeef:x:y:z' };   // even an unreadable encrypted copy does not matter
    config.gatewaySecrets.keyFile = ''; secretBox.resetSecretBoxCache();
    writeResult = { changed: true, existed: false };
    const res = await runWithTimers(deployGateway(7));
    expect(res.status).toBe('success');
    expect(updates.at(-1)[3]).toBe(checksumOf(base));
  });

  it('encrypted-only with the key: FreeSWITCH gets the decrypted password; the file equals the plain row\'s; plain fingerprint (Stage A)', async () => {
    row = encOnly();
    writeResult = { changed: true, existed: false };
    const res = await runWithTimers(deployGateway(7));
    expect(res.status).toBe('success');
    expect(sofia.loaded.get('zz_gw').password).toBe(base.password);
    const written = readFileSync(writes[0], 'utf8');
    expect(written.replace(/^ {2}Generated: [^\n]*\n/m, '')).toBe(generateGatewayXml(base).replace(/^ {2}Generated: [^\n]*\n/m, ''));
    expect(updates.at(-1)[3]).toBe(checksumOf(base));        // Stage A: exactly what older code writes and reads
  });

  it('a gateway deployed by older code (plain SHA-256), key present: not pending, not re-registered, fingerprint unchanged', async () => {
    await loadInto(sofia, base);
    row = { ...base };                                       // deployed_checksum = plain SHA of this file
    writeResult = { changed: false, existed: true };
    const res = await runWithTimers(deployGateway(7));
    expect(res.status).toBe('success');
    expect(killed()).toBe(false);
    expect(updates.at(-1)[3]).toBe(checksumOf(base));        // byte-for-byte what older code wrote
  });

  it('a keyed fingerprint (as Stage B will write) is recognised too: not re-registered', async () => {
    const gp = await import('../../services/gatewayPassword.js');
    await loadInto(sofia, base);
    row = { ...base, deployed_checksum: gp.keyedGatewayChecksum(generateGatewayXml(base)) };
    writeResult = { changed: false, existed: true };
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(killed()).toBe(false);
  });
});

describe('PR-E: the gateway deploy writes and reloads inside the shared FreeSWITCH writer lock', () => {
  it('the lock is taken before the write, every ESL reload / rescan runs inside it, and it is let go before the result is recorded', async () => {
    const seen = [];
    eslCommand.mockImplementation((cmd) => { if (!cmd.startsWith('sofia status')) { seen.push([cmd, currentFsWriterGeneration()]); fakeLock.events.push(`esl:${cmd}`); } return sofia.command(cmd); });
    const { writeGatewayFile } = await import('../../services/gatewayFileWriter.js');
    writeGatewayFile.mockImplementationOnce(async (filePath, xml) => {
      fakeLock.events.push(`write:${currentFsWriterGeneration()}`);
      writeFileSync(path.join(ext, path.basename(filePath)), xml);
      return { filePath, changed: true, existed: false };
    });
    const res = await runWithTimers(deployGateway(7));
    expect(res.status).toBe('success');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(([, g]) => g === 1)).toBe(true);                       // reloadxml and rescan: inside the lock
    const e = fakeLock.events;
    expect(e[0]).toBe(`acquire:gateway deploy:${deployLimits.profileWaitMs}`);
    expect(e[1]).toBe('write:1');
    expect(e.indexOf('fence')).toBeLessThan(e.indexOf('esl:reloadxml'));    // assertHeld right before the reload
    expect(e.filter((x) => x.startsWith('release'))).toEqual(['release:gateway deploy']);
  });

  it('review fix: killgw and "sofia profile … rescan" are fenced too; a lock lost after reloadxml sends neither', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };                                   // an edit: reloadxml, killgw, rescan
    eslCommand.mockImplementation((cmd) => { if (!cmd.startsWith('sofia status')) fakeLock.events.push(`esl:${cmd}`); return sofia.command(cmd); });
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    const e = fakeLock.events;
    for (const c of ['esl:reloadxml', 'esl:sofia profile external killgw zz_gw', 'esl:sofia profile external rescan']) {
      expect(e.indexOf(c)).toBeGreaterThan(0);
      expect(e[e.indexOf(c) - 1]).toBe('fence');                           // fenceMutation right before each command
    }
    resetFakeLock();
    row = { ...base, host: '10.0.0.4' };
    eslCommand.mockImplementation((cmd) => {
      if (!cmd.startsWith('sofia status')) fakeLock.events.push(`esl:${cmd}`);
      if (cmd === 'reloadxml') fakeLock.lost = 'fence_changed';            // FS-CC took over during the reload
      return sofia.command(cmd);
    });
    await runWithTimers(deployGateway(7)).catch(() => {});
    expect(fakeLock.events.filter((x) => x.startsWith('esl:'))).toEqual(['esl:reloadxml']);
  });

  it('FS-CC holds the lock: refused in plain words, nothing written, no reload', async () => {
    fakeLock.busy = 'FreeSWITCH is being updated by FS-CC (queue export) since 10:00 UTC, so FS-ENRS changed nothing. Try again in a minute.';
    await expect(runWithTimers(deployGateway(7))).rejects.toMatchObject({ status: 409,
      httpBody: { code: 'FS_WRITER_LOCK_BUSY', error: expect.stringContaining('FS-CC (queue export)') } });
    expect(writes).toEqual([]);
    expect(cmds().filter((c) => !c.startsWith('sofia status'))).toEqual([]);
  });

  it('the lock is lost after the write (e.g. FS-CC took over): no reload is sent', async () => {
    const { writeGatewayFile } = await import('../../services/gatewayFileWriter.js');
    writeGatewayFile.mockImplementationOnce(async (filePath) => { fakeLock.lost = 'fence_changed'; return { filePath, changed: true, existed: false }; });
    const out = await runWithTimers(deployGateway(7)).then((v) => ({ v }), (e) => ({ e }));
    expect(JSON.stringify(out.v ?? out.e.httpBody ?? out.e.message)).toMatch(/lost the FreeSWITCH writer lock during the deploy|lost its hold on the FreeSWITCH writer lock|FS_WRITER_LOCK_LOST/);
    expect(cmds().filter((c) => !c.startsWith('sofia status'))).toEqual([]);
  });
});
