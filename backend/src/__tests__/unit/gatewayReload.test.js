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

function sqlAnswer(sql, params) {
  if (/^\s*SELECT \* FROM sip_gateways/.test(sql)) return { rows: [row] };
  if (/pg_try_advisory_xact_lock/.test(sql)) return { rows: [{ ok: db.lockFree }] };
  if (/FROM sip_gateways WHERE lower\(name\)/.test(sql)) return { rows: db.sameName ? [{ id: 99 }] : [] };
  if (/FROM ens_campaigns c/.test(sql)) return { rows: db.campaign ? [{ campaign_id: 5 }] : [] };
  if (/^\s*UPDATE sip_gateways/.test(sql)) { updates.push(params); return { rows: [] }; }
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
    writes.push(target);
    writeFileSync(target, xml);     // what FreeSWITCH would read
    return { filePath, ...writeResult };
  }),
  // The real one reads the folder bounded and without following links (gatewayFileWriter tests).
  otherFileDefinesGateway: vi.fn(async (dir, name, ownBase) => readdirSync(ext)
    .filter(f => f !== ownBase && f.endsWith('.xml'))
    .some(f => new RegExp(`<gateway\\s+name="${name}"`, 'i').test(readFileSync(path.join(ext, f), 'utf8'))) && 'defined'),
}));
vi.mock('../../services/eslService.js', () => ({ eslCommand: (cmd) => eslCommand(cmd) }));

const { deployGateway, parseGatewayStatus, liveMatches, gatewayNameAllowed, UNREGISTER_SETTLE_MS } = await import('../../services/gatewayDeployment.js');

const base = { id: 7, name: 'zz_gw', type: 'generic_sip', host: '10.0.0.1', port: 5060, username: 'u1',
  password: 'pw-not-logged', register: true, caller_id_in_from: false, is_active: true };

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
  updates.length = 0; writes.length = 0;
  row = { ...base }; writeResult = { changed: true, existed: true };
  db = { lockFree: true, sameName: false, campaign: false };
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
    expect(c.indexOf('sofia profile external killgw zz_gw')).toBeLessThan(c.indexOf('reloadxml'));
    expect(c.some(x => /profile external (restart|stop)/.test(x))).toBe(false);
    expect(updates.at(-1)).toEqual([7, 'success', null]);
  });

  it('a registering gateway: the new one is loaded only after the old one had time to UN-REGISTER (review R2-1)', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    const at = {};
    eslCommand.mockImplementation((cmd) => { at[cmd.split(' ').slice(-2).join(' ')] ??= Date.now(); return sofia.command(cmd); });
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(at['reloadxml'] - at['killgw zz_gw']).toBeGreaterThanOrEqual(UNREGISTER_SETTLE_MS);
  });

  it('a gateway that does not register is loaded again without that wait', async () => {
    const gw = { ...base, register: false };
    await loadInto(sofia, gw);
    row = { ...gw, host: '10.0.0.3' };
    const at = {};
    eslCommand.mockImplementation((cmd) => { at[cmd.split(' ').slice(-2).join(' ')] ??= Date.now(); return sofia.command(cmd); });
    expect((await runWithTimers(deployGateway(7))).status).toBe('success');
    expect(at['reloadxml'] - at['killgw zz_gw']).toBeLessThan(UNREGISTER_SETTLE_MS);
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
    expect(updates.at(-1)).toEqual([7, 'failed', res.verify_message]);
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

  it('a gateway removed only after the first rescan is loaded by a second rescan', async () => {
    sofia = createFakeSofia(ext, { killDelay: 60 });      // gone after ~60 status checks (> the 10 s removal wait)
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    const res = await runWithTimers(deployGateway(7));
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

  it('FreeSWITCH fails after the killgw: the rescan still runs, and the message says the gateway was removed', async () => {
    await loadInto(sofia, base);
    row = { ...base, host: '10.0.0.3' };
    eslCommand.mockImplementation(async (cmd) => {
      if (cmd === 'reloadxml') throw new Error('ESL timeout');
      return sofia.command(cmd);
    });
    const res = await runWithTimers(deployGateway(7));
    expect(res).toMatchObject({ status: 'failed', reloaded: false });
    expect(res.reload_error).toMatch(/ESL timeout\. The gateway "zz_gw" was removed from FreeSWITCH; deploy again to load it\./);
    expect(cmds()).toContain('sofia profile external rescan');
  });

  it('FreeSWITCH not reachable: the file is written, nothing removed, failed with the reason', async () => {
    eslCommand.mockRejectedValue(new Error('ESL not connected'));
    const res = await runWithTimers(deployGateway(7));
    expect(res).toMatchObject({ status: 'failed', reloaded: false, reload_error: 'ESL not connected' });
    expect(killed()).toBe(false);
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

  it('FreeSWITCH cannot be asked and a customer file defines the name: refused, nothing written (review R2-3)', async () => {
    writeFileSync(path.join(ext, 'carrier.xml'), '<include><gateway name="zz_gw"/></include>\n');
    eslCommand.mockImplementation(async () => { throw new Error('ESL not connected'); });
    await expect(runWithTimers(deployGateway(7))).rejects.toMatchObject({ httpBody: { code: 'GATEWAY_NAME_IN_USE' } });
    expect(writes).toEqual([]);
  });

  it('a second deploy of the same gateway while one runs: refused (one at a time)', async () => {
    db.lockFree = false;
    await expect(deployGateway(7)).rejects.toMatchObject({ httpBody: { code: 'GATEWAY_DEPLOY_RUNNING' } });
    expect(eslCommand).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });
});
