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
    const sa = callingPart({ connected: true, status: { ready: true, uptimeSec: 9, version: '1.10' }, profiles: [{ name: 'external', running: false }] }, true);
    expect(sa).toMatchObject({ state: 'warn', version: '1.10', uptimeSec: 9 });
    expect(sa.text).toMatch(/the SIP profile external is not running/);
  });
});

describe('trunks', () => {
  const row = (o = {}) => ({ name: 'gw', type: 'generic_sip', register: true, is_active: true, last_deployed_at: '2027-01-01T10:00:00Z', deploy_state: 'deployed', ...o });
  it('runtime states in admin words', () => {
    expect(trunkState(row(), { registration: 'REGED', status: 'UP' }).state).toBe('signed_in');
    expect(trunkState(row({ register: false }), { registration: 'NOREG' })).toMatchObject({ state: 'by_address' });
    expect(trunkState(row(), { registration: 'NOREG' }).problem).toBeUndefined();        // PBX/SBC peer: never a problem
    expect(trunkState(row(), { registration: 'FAIL_WAIT' })).toMatchObject({ state: 'not_signed_in', problem: true });
    expect(trunkState(row(), { registration: 'REGED', status: 'DOWN' })).toMatchObject({ state: 'down', problem: true });
    expect(trunkState(row(), { registration: 'TRYING' }).state).toBe('connecting');
    expect(trunkState(row(), undefined)).toMatchObject({ state: 'not_running', problem: true });
    expect(trunkState(row({ last_deployed_at: null }), undefined).state).toBe('not_applied');
    expect(trunkState(row({ is_active: false }), undefined).state).toBe('off');
  });
  it('deploy states', () => {
    expect(trunkDeployText(row()).state).toBe('applied');
    expect(trunkDeployText(row({ deploy_state: 'legacy' })).state).toBe('applied');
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
    expect(trunksPart([row()], null, true, new Set()).serverOnly).toEqual([]);
  });
});

describe('IVR deploys', () => {
  it('up to date, pending, never, failed; shared file state; names of people only for platform', () => {
    const flows = [
      { name: 'A', latest_version: 3, deployed_version: 3, deployed_at: '2027-01-01T09:00:00Z', deploy_status: 'success', deployed_by_name: 'Ann' },
      { name: 'B', latest_version: 4, deployed_version: 2, deployed_at: '2027-01-01T10:00:00Z', deploy_status: 'success' },
      { name: 'C', latest_version: 1, deployed_version: null, deployed_at: null, deploy_status: null },
      { name: 'D', latest_version: 2, deployed_version: 2, deployed_at: '2027-01-01T08:00:00Z', deploy_status: 'partial' },
    ];
    const p = ivrPart(flows, { state: 'restored', deployed_at: '2027-01-01T10:00:00Z', message: '/etc/freeswitch/x' }, false);
    expect(p.items.map((i) => i.state)).toEqual(['applied', 'pending', 'pending', 'failed']);
    expect(p.items[1].text).toBe('Version 4 published, version 2 running');
    expect(p.items[2].text).toBe('Published, never deployed');
    expect(p).toMatchObject({ total: 4, pending: 2, failed: 1, last: { name: 'B' } });
    expect(p.sharedFile).toMatchObject({ state: 'restored', problem: true });
    expect(JSON.stringify(p)).not.toMatch(/etc\/freeswitch|Ann/);
    const sa = ivrPart(flows, { state: 'restored', message: '/etc/freeswitch/x' }, true);
    expect(sa.items[0].by).toBe('Ann');
    expect(sa.sharedFile.message).toBe('/etc/freeswitch/x');
    expect(ivrPart([], null, false)).toMatchObject({ total: 0, last: null, sharedFile: null });
  });
});

describe('unmanaged rules and attention', () => {
  it('counts by owner without the platform rules; unavailable with a reason', () => {
    const u = unmanagedPart({ complete: true, inspectedAt: 't', summary: { byOwner: { enrs: 5, customer: 3, sample: 7, fscc: 1 } } });
    expect(u).toMatchObject({ available: true, total: 11, complete: true });
    expect(u.groups[0]).toEqual({ owner: 'sample', label: 'FreeSWITCH examples', count: 7 });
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
    expect(a[2].text).toBe('1 IVR has published changes that are not deployed.');
    expect(attentionItems({ calling: { state: 'down', text: 'down' }, platform: false })[0].link).toBeNull();
  });
});

describe('within()', () => {
  it('value, fallback on failure, fallback on time-out', async () => {
    expect(await within(Promise.resolve(1), 50, 0)).toBe(1);
    expect(await within(Promise.reject(new Error('x')), 50, 'f')).toBe('f');
    expect(await within(new Promise(() => {}), 20, 't')).toBe('t');
  });
});
