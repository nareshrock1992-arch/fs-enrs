// PBX REL-1 slice 2 — phone system status builders (pure).
import { describe, it, expect } from 'vitest';
import {
  assertStatusCommand, parseFsStatus, parseSofiaProfiles, callingPart, trunkState, trunkDeployText, trunksPart, ivrPart,
  unmanagedPart, attentionItems,
} from '../../services/pbx/phoneSystemStatus.js';
import { within } from '../../controllers/pbxStatusController.js';

describe('allow-list', () => {
  it('only the three read commands pass', () => {
    for (const c of ['status', 'sofia xmlstatus', 'sofia xmlstatus gateway']) expect(assertStatusCommand(c)).toBe(c);
    for (const c of ['reloadxml', 'sofia profile external restart', 'status; reloadxml', 'sofia xmlstatus gateway x', 'originate x']) {
      expect(() => assertStatusCommand(c)).toThrow(/not allowed/);
    }
  });
});

describe('FreeSWITCH facts', () => {
  it('status: up time, version, ready', () => {
    expect(parseFsStatus('UP 1 year, 2 days, 3 hours, 4 minutes, 5 seconds, 6 milliseconds\nFreeSWITCH (Version 1.10.12-release git 1 64bit) is ready'))
      .toEqual({ ready: true, uptimeSec: (367 * 86400) + 3 * 3600 + 4 * 60 + 5, version: '1.10.12-release' });
    expect(parseFsStatus('garbage')).toEqual({ ready: false, uptimeSec: null, version: null });
  });
  it('profiles: names and running only, aliases and gateways skipped, addresses dropped', () => {
    const xml = '<profiles><profile><name>internal</name><type>profile</type><data>sip:x@10.0.0.1</data><state>RUNNING (0)</state></profile>' +
      '<profile><name>10.0.0.1</name><type>alias</type><data>internal</data><state>ALIASED</state></profile>' +
      '<profile><name>external::carrier</name><type>gateway</type><data>sip:y</data><state>REGED</state></profile>' +
      '<profile><name>external</name><type>profile</type><data>sip:x@10.0.0.1:5080</data><state>DOWN</state></profile></profiles>';
    expect(parseSofiaProfiles(xml)).toEqual([{ name: 'internal', running: true }, { name: 'external', running: false }]);
  });
  it('calling: tenant gets two words only; platform sees stopped profiles as a warning', () => {
    expect(callingPart({ connected: true, status: { ready: true, uptimeSec: 9, version: '1.10' }, profiles: [{ name: 'internal', running: true }] }, false))
      .toEqual({ state: 'ok', text: 'Calling is working.' });
    expect(callingPart({ connected: false }, false).state).toBe('down');
    expect(callingPart({ connected: true, status: { ready: false } }, false).state).toBe('down');
    expect(callingPart({ connected: true, status: null }, false)).toMatchObject({ state: 'warn', cause: 'no_answer', text: expect.stringMatching(/did not answer in time/) });
    expect(callingPart({ connected: true, status: null, profiles: [{ name: 'external', running: false }] }, true).cause).toBe('no_answer');
    const sa = callingPart({ connected: true, status: { ready: true, uptimeSec: 9, version: '1.10' }, profiles: [{ name: 'external', running: false }] }, true);
    expect(sa).toMatchObject({ state: 'warn', cause: 'profiles', version: '1.10', uptimeSec: 9 });
    expect(sa.text).toMatch(/the SIP profile external is not running/);
  });
});

describe('trunks', () => {
  const row = (o = {}) => ({ name: 'gw', type: 'generic_sip', register: true, is_active: true, last_deployed_at: '2027-01-01T10:00:00Z', deploy_state: 'deployed', ...o });
  it('runtime states in admin words', () => {
    expect(trunkState(row(), { registration: 'REGED', status: 'UP' }).state).toBe('signed_in');
    // Lab 2027-01-01: FreeSWITCH says UP for a gateway it never pings; that is not "connected".
    expect(trunkState(row({ register: false }), { registration: 'NOREG', status: 'UP', pingMs: null }))
      .toMatchObject({ state: 'unchecked', text: 'No sign-in needed · not checked, the keep-alive check is off' });
    expect(trunkState(row({ register: false }), { registration: 'NOREG', status: 'UP', pingMs: 12 }))
      .toMatchObject({ state: 'by_address', text: 'Answering keep-alive checks · no sign-in needed' });
    expect(trunkState(row({ register: false }), { registration: 'NOREG', status: 'DOWN', pingMs: 0 })).toMatchObject({ state: 'down', problem: true });
    expect(trunkState(row(), { registration: 'NOREG' }).problem).toBeUndefined();        // PBX/SBC peer: never a problem
    expect(trunkState(row(), { registration: 'FAIL_WAIT' })).toMatchObject({ state: 'not_signed_in', problem: true });
    expect(trunkState(row(), { registration: 'REGED', status: 'DOWN' })).toMatchObject({ state: 'down', problem: true });
    expect(trunkState(row(), { registration: 'TRYING' }).state).toBe('connecting');
    expect(trunkState(row(), undefined)).toMatchObject({ state: 'not_running', problem: true });
    expect(trunkState(row({ last_deployed_at: null }), undefined).state).toBe('not_applied');
    expect(trunkState(row({ is_active: false }), undefined).state).toBe('off');
    expect(trunkState(row({ is_active: false }), { registration: 'REGED' })).toMatchObject({ state: 'off_running', problem: true });
    expect(trunkState(row({ deleted: true }), { registration: 'REGED' })).toMatchObject({ state: 'removing', problem: true });
    expect(trunkState(row({ deleted: true }), undefined).state).toBe('off');
    // never applied: a same-named server gateway's state is never shown
    expect(trunkState(row({ last_deployed_at: null }), { registration: 'REGED', status: 'UP' }).state).toBe('not_applied');
  });
  it('deploy states', () => {
    expect(trunkDeployText(row()).state).toBe('applied');
    expect(trunkDeployText(row({ deploy_state: 'legacy' })).state).toBe('applied');
    expect(trunkDeployText(row({ deploy_state: null })).state).toBe('applied');
    expect(trunkDeployText(row({ deploy_state: null, last_deployed_at: null })).state).toBe('never');
    expect(trunkDeployText(row({ deploy_state: 'saved' }))).toMatchObject({ state: 'pending', problem: true });
    expect(trunkDeployText(row({ deploy_state: 'saved', last_deployed_at: null })).problem).toBeUndefined();
    expect(trunkDeployText(row({ deploy_state: 'failed' }))).toMatchObject({ state: 'failed', problem: true });
    expect(trunkDeployText(row({ deploy_state: 'never', last_deployed_at: null })).state).toBe('never');
  });
  it('part: counts, last applied, server-only for platform only, no live fields copied', () => {
    const live = [{ name: 'gw', registration: 'REGED', status: 'UP', proxy: '10.0.0.9', realm: 'r' }, { name: 'stray', registration: 'REGED' }];
    const t = trunksPart([row({ tenant_name: 'A', deploy_state: 'failed', deploy_message: 'boom' })], live, false, new Set(['gw']));
    expect(t).toMatchObject({ available: true, total: 1, up: 1, problems: 1 });
    expect(t.serverOnly).toBeUndefined();
    expect(JSON.stringify(t)).not.toMatch(/10\.0\.0\.9|boom|"A"/);
    const sa = trunksPart([row({ tenant_name: 'A', deploy_state: 'failed', deploy_message: 'boom' })], live, true, new Set(['gw']));
    expect(sa.serverOnly).toEqual([{ name: 'stray', stateText: 'Signed in' }]);
    expect(sa.items[0]).toMatchObject({ tenant: 'A', message: 'boom' });
    expect(trunksPart([row()], null, true, new Set()).items[0].state).toBe('unknown');
    // QA gap: signed in + keep-alive answering count as up; keep-alive off is unchecked; server-only text has no nested brackets
    const mixed = trunksPart(
      [row({ name: 'a' }), row({ name: 'b', register: false }), row({ name: 'c', register: false })],
      [{ name: 'a', registration: 'REGED', status: 'UP', pingMs: null }, { name: 'b', registration: 'NOREG', status: 'UP', pingMs: 9 },
        { name: 'c', registration: 'NOREG', status: 'UP', pingMs: null }, { name: 'srv', registration: 'NOREG', status: 'UP', pingMs: null }],
      true, new Set(['a', 'b', 'c']));
    expect(mixed).toMatchObject({ up: 2, unchecked: 1, total: 3, problems: 0 });
    expect(mixed.serverOnly).toEqual([{ name: 'srv', stateText: 'No sign-in needed · not checked, the keep-alive check is off' }]);
    expect(trunksPart([row()], null, true, new Set()).serverOnly).toBeUndefined();
    // platform names unreadable: no server-only list (another tenant's trunk must not look "outside the platform")
    expect(trunksPart([row()], live, true, null).serverOnly).toBeUndefined();
    // removed and no longer running: not listed; removed but held: listed, not counted in the total
    const held = trunksPart([row(), row({ name: 'old', deleted: true }), row({ name: 'gone', deleted: true })], [...live, { name: 'old', registration: 'REGED' }], true, new Set(['gw', 'old', 'gone']));
    expect(held.items.map((i) => i.name)).toEqual(['gw', 'old']);
    expect(held.total).toBe(1);
  });
});

describe('IVR deploys', () => {
  it('deployed (callers hear the latest published version), never deployed, failed, partial; shared file; people and tenants only for platform', () => {
    const flows = [
      { flow_uuid: 'u1', name: 'A', tenant_name: 'Tenant One', latest_version: 3, deployed_at: '2027-01-01T09:00:00Z', deploy_status: 'success', deployed_by_name: 'Ann' },
      { flow_uuid: 'u2', name: 'B', latest_version: 4, deployed_at: '2027-01-01T10:00:00Z', deploy_status: 'success' },
      { flow_uuid: 'u3', name: 'C', latest_version: 1, deployed_at: null, deploy_status: null },
      { flow_uuid: 'u4', name: 'D', latest_version: 2, deployed_at: '2027-01-01T08:00:00Z', deploy_status: 'partial' },
      { flow_uuid: 'u5', name: 'E', latest_version: 2, deployed_at: '2027-01-01T07:00:00Z', deploy_status: 'failed' },
    ];
    const p = ivrPart(flows, { state: 'restored', deployed_at: '2027-01-01T10:00:00Z', message: '/etc/freeswitch/x' }, false);
    expect(p.items.map((i) => i.state)).toEqual(['applied', 'applied', 'pending', 'failed', 'failed']);
    expect(p.items[1].text).toBe('Deployed · callers hear version 4');
    expect(p.items[2].text).toMatch(/^Published, not deployed yet/);
    expect(p.items[3].text).toBe('The last deploy only partly worked');
    expect(p).toMatchObject({ total: 5, pending: 1, failed: 2, last: { name: 'B' } });
    expect(p.items[0].id).toBe('u1');
    expect(p.sharedFile).toMatchObject({ state: 'restored', problem: true });
    expect(p.sharedFile.at).toBeUndefined();
    expect(JSON.stringify(p)).not.toMatch(/etc\/freeswitch|Ann|Tenant One/);
    const sa = ivrPart(flows, { state: 'restored', deployed_at: '2027-01-01T10:00:00Z', message: '/etc/freeswitch/x' }, true);
    expect(sa.items[0]).toMatchObject({ by: 'Ann', tenant: 'Tenant One' });
    expect(sa.sharedFile).toMatchObject({ message: '/etc/freeswitch/x', at: '2027-01-01T10:00:00Z' });
    expect(ivrPart([], null, false)).toMatchObject({ total: 0, last: null, sharedFile: null });
  });
});

describe('unmanaged rules and attention', () => {
  it('counts by owner without the platform rules; unavailable with a reason', () => {
    const u = unmanagedPart({ complete: true, inspectedAt: 't', summary: { byOwner: { enrs: 5, customer: 3, sample: 7, fscc: 1 } } });
    expect(u).toMatchObject({ available: true, total: 11, complete: true });
    expect(u.groups[0]).toEqual({ owner: 'sample', label: 'FreeSWITCH examples', count: 7 });
    // Lab 2027-01-01: the enrs_ivr_<number> rules FS-ENRS generated are 'enrs-legacy' in ownership.js: they are managed.
    expect(unmanagedPart({ summary: { byOwner: { 'enrs-legacy': 9, enrs: 0, sample: 86, customer: 11 } } }).total).toBe(97);
    expect(unmanagedPart(null, 'FreeSWITCH is not reachable')).toEqual({ available: false, reason: 'FreeSWITCH is not reachable' });
  });
  it('attention: bad before warn, links to the fixing page', () => {
    const a = attentionItems({
      calling: { state: 'ok' },
      trunks: { available: true, items: [
        { name: 'x', kind: 'SIP trunk', state: 'signed_in', applied: 'pending', appliedText: 'Changed since it was last applied', problem: true },
        { name: 'y', kind: 'Cisco connection', state: 'not_signed_in', stateText: 'Not signed in', applied: 'applied', problem: true },
      ] },
      ivr: { pending: 1, failed: 0, sharedFile: { state: 'applied', problem: false } },
      platform: false,
    });
    expect(a.map((i) => i.tone)).toEqual(['bad', 'warn', 'warn']);
    expect(a[0]).toEqual({ tone: 'bad', text: 'Cisco connection “y”: not signed in.', link: '/settings/gateways' });
    expect(a[2].text).toBe('1 IVR is published but not deployed yet.');
    const rm = attentionItems({ calling: { state: 'ok' }, trunks: { available: true, items: [
      { name: 'old', kind: 'SIP trunk', state: 'removing', stateText: 'Removed, but still running on the phone system until it is released', applied: 'applied', appliedText: 'Applied', problem: true }] }, platform: false });
    expect(rm[0]).toMatchObject({ tone: 'warn', text: 'SIP trunk “old”: removed, but still running on the phone system until it is released.' });
    expect(attentionItems({ calling: { state: 'down', text: 'down' }, platform: false })[0].link).toBeNull();
    // unreadable sources are said, never "nothing needs attention"
    const un = attentionItems({ calling: { state: 'ok' }, trunks: { available: false, reason: 'x' }, ivr: { available: false, reason: 'y' }, platform: false });
    expect(un.map((i) => i.text)).toEqual(['Trunks could not be checked.', 'IVR deploys could not be checked.']);
  });
});

describe('within()', () => {
  it('value, fallback on failure, fallback on time-out', async () => {
    expect(await within(Promise.resolve(1), 50, 0)).toBe(1);
    expect(await within(Promise.reject(new Error('x')), 50, 'f')).toBe('f');
    expect(await within(new Promise(() => {}), 20, 't')).toBe('t');
  });
});
