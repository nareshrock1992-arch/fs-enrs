// PBX REL-1 slice 2 (browser side): Phone system status. Who sees the page, the tiles' words, every state (loading,
// error, FreeSWITCH down, nothing set up), what a tenant admin never sees, and the System Health embedding.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

const state = vi.hoisted(() => ({ user: null, activeTenantId: null, activeTenantName: null }));
vi.mock('../store/authStore.js', () => ({ useAuthStore: (sel) => sel(state) }));
vi.mock('../api/client.js', () => ({ api: new Proxy({}, { get: () => new Proxy({}, { get: () => vi.fn(() => new Promise(() => {})) }) }) }));

const { NAV } = await import('../components/layout/navigation.js');
const { visibleNav } = await import('../auth/permissions.js');
const { default: PhoneSystemPage, PhoneSystemBody } = await import('../pages/pbx/PhoneSystemStatus.jsx');
const { default: SystemHealth } = await import('../pages/admin/SystemHealth.jsx');
const M = await import('../pages/pbx/phoneStatusModel.js');

const html = (el) => renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>);
const links = (role) => visibleNav(NAV, { role }).flatMap((n) => (n.children ? n.children : [n])).map((c) => c.to);

const TENANT = {
  scope: 'tenant',
  calling: { state: 'ok', text: 'Calling is working.' },
  trunks: {
    available: true, total: 2, up: 2, problems: 1,
    items: [
      { name: 'stc_main', kind: 'SIP trunk', state: 'signed_in', stateText: 'Signed in', applied: 'applied', appliedText: 'Applied', lastAppliedAt: null, problem: false },
      { name: 'hq_avaya', kind: 'Avaya connection', state: 'by_address', stateText: 'Connected by address (no sign-in needed)', applied: 'pending', appliedText: 'Changed since it was last applied', lastAppliedAt: null, problem: true },
    ],
    lastApplied: { name: 'stc_main', at: '2027-01-01T09:00:00Z', state: 'applied', text: 'Applied' },
  },
  ivr: {
    available: true, total: 1, pending: 1, failed: 0,
    items: [{ name: 'Main IVR', publishedVersion: 3, deployedVersion: 2, lastDeployAt: '2027-01-01T10:00:00Z', state: 'pending', text: 'Version 3 published, version 2 running', problem: true }],
    last: { name: 'Main IVR', at: '2027-01-01T10:00:00Z', state: 'pending', text: 'Version 3 published, version 2 running' },
    sharedFile: { state: 'applied', text: 'Applied', problem: false, at: null },
  },
  attention: [
    { tone: 'warn', text: 'Avaya connection “hq_avaya”: changed since it was last applied.', link: '/settings/gateways' },
    { tone: 'warn', text: '1 IVR has published changes that are not deployed.', link: '/deployment' },
  ],
};
const PLATFORM = {
  ...TENANT,
  scope: 'all',
  calling: { state: 'ok', text: 'Calling is working.', version: '1.10.12-release', uptimeSec: 2 * 86400 + 3600, profiles: [{ name: 'internal', running: true }] },
  trunks: { ...TENANT.trunks, items: TENANT.trunks.items.map((t) => ({ ...t, tenant: 'ZZ Hospital' })), serverOnly: [{ name: 'old_carrier', stateText: 'Signed in' }] },
  unmanaged: { available: true, total: 9, groups: [{ owner: 'sample', label: 'FreeSWITCH examples', count: 7 }, { owner: 'customer', label: 'Set up directly on the server', count: 2 }], complete: true },
};

beforeEach(() => { state.user = { role: 'ADMIN' }; state.activeTenantId = null; });

describe('menu and route', () => {
  it('admins and super admins see Phone system; other roles do not', () => {
    expect(links('SUPER_ADMIN')).toContain('/phone-system');
    expect(links('ADMIN')).toContain('/phone-system');
    for (const r of ['SUPERVISOR', 'OPERATOR', 'VIEWER']) expect(links(r)).not.toContain('/phone-system');
  });
  it('the page renders its header and starts loading', () => {
    const out = html(<PhoneSystemPage />);
    expect(out).toMatch(/Phone system/);
    expect(out).toMatch(/Checking the phone system/);
  });
});

describe('tenant admin view', () => {
  it('tiles, attention with links, trunks (external PBX by address) and IVRs in plain words', () => {
    const out = html(<PhoneSystemBody data={TENANT} platform={false} />);
    expect(out).toMatch(/Calling/);
    expect(out).toMatch(/2 of 2 connected/);
    expect(out).toMatch(/1 needs attention/);
    expect(out).toMatch(/hq_avaya · Avaya connection/);
    expect(out).toMatch(/Connected by address \(no sign-in needed\)/);
    expect(out).toMatch(/href="\/settings\/gateways"/);
    expect(out).toMatch(/href="\/deployment"/);
    expect(out).toMatch(/aria-label="Warning"/);
    expect(out).toMatch(/Version 3 published, version 2 running/);
    expect(out).not.toMatch(/Not managed by the platform|FreeSWITCH 1\.10|old_carrier|ZZ Hospital/);
  });
  it('nothing set up, nothing to attend to', () => {
    const out = html(<PhoneSystemBody data={{ calling: { state: 'ok' }, trunks: { available: true, total: 0, up: 0, problems: 0, items: [] }, ivr: { available: true, total: 0, items: [], sharedFile: null }, attention: [] }} />);
    expect(out).toMatch(/None set up/);
    expect(out).toMatch(/Nothing needs attention/);
    expect(out).toMatch(/No trunks or PBX connections are set up/);
    expect(out).toMatch(/No IVR has been published yet/);
    expect(out).toMatch(/No deploys yet/);
  });
  it('FreeSWITCH down: "Not reachable", trunk state not checked', () => {
    const down = { ...TENANT, calling: { state: 'down', text: 'The phone system is not reachable, so calls may not be working.' },
      trunks: { ...TENANT.trunks, available: false, items: TENANT.trunks.items.map((t) => ({ ...t, state: 'unknown', stateText: 'Not checked', problem: false })) },
      attention: [{ tone: 'bad', text: 'The phone system is not reachable, so calls may not be working.', link: null }] };
    const out = html(<PhoneSystemBody data={down} />);
    expect(out).toMatch(/Not reachable/);
    expect(out).toMatch(/Their state could not be read/);
    expect(out).toMatch(/state not checked/);
  });
  it('connected but no answer in time: the tile never says "Working"', () => {
    const t = M.tiles({ ...TENANT, calling: { state: 'warn', text: 'The phone system is connected but did not answer in time, so calls may be affected.' } });
    expect(t[0]).toMatchObject({ id: 'calling', value: 'Not answering in time', tone: 'warn' });
    const p = M.tiles({ ...PLATFORM, calling: { ...PLATFORM.calling, state: 'warn', cause: 'profiles', profiles: [{ name: 'external', running: false }] } }, { platform: true });
    expect(p[0].value).toBe('Working, check profiles');
    // timeout with a stopped profile too: still "not answering"
    const both = M.tiles({ ...PLATFORM, calling: { state: 'warn', cause: 'no_answer', profiles: [{ name: 'external', running: false }] } }, { platform: true });
    expect(both[0].value).toBe('Not answering in time');
  });
  it('error and loading states; a failed refresh keeps the last known state under the error', () => {
    expect(html(<PhoneSystemBody error="The phone system status could not be loaded. Please try again." />)).toMatch(/role="alert"/);
    const kept = html(<PhoneSystemBody data={TENANT} error="The phone system status could not be loaded. Please try again." />);
    expect(kept).toMatch(/The last known state is shown below/);
    expect(kept).toMatch(/2 of 2 connected/);
    expect(html(<PhoneSystemBody data={null} />)).toMatch(/Checking the phone system/);
  });
});

describe('super admin view', () => {
  it('version and up time, tenants, server-only trunks, unmanaged rules with a link to Numbers', () => {
    const out = html(<PhoneSystemBody data={PLATFORM} platform />);
    expect(out).toMatch(/FreeSWITCH 1\.10\.12-release · up 2 days 1 h/);
    expect(out).toMatch(/ZZ Hospital/);
    expect(out).toMatch(/old_carrier \(signed in\)/);
    expect(out).toMatch(/9 rules/);
    expect(out).toMatch(/7 FreeSWITCH examples · 2 set up directly on the server/);
    expect(out).toMatch(/7 · FreeSWITCH examples/);
    expect(out).toMatch(/href="\/numbers"/);
  });
  it('All Tenants: IVR rows say which organization', () => {
    const d = { ...PLATFORM, ivr: { ...PLATFORM.ivr, items: [{ ...PLATFORM.ivr.items[0], id: 'u1', tenant: 'ZZ Logistics', by: 'Ann' }] } };
    expect(html(<PhoneSystemBody data={d} platform />)).toMatch(/ZZ Logistics · by Ann/);
  });
  it('on System Health the Calling tile is hidden (the checks below already show FreeSWITCH)', () => {
    const t = M.tiles(PLATFORM, { showCalling: false, platform: true }).map((x) => x.id);
    expect(t).toEqual(['trunks', 'last', 'unmanaged']);
    expect(M.tiles(PLATFORM, { showCalling: true, platform: true })[0].id).toBe('calling');
  });
  it('System Health: the Phone system section comes after the contact-center checks, with one Check again button', () => {
    state.user = { role: 'SUPER_ADMIN' };
    const out = html(<SystemHealth load={() => new Promise(() => {})} />);
    expect(out).toMatch(/Phone system \(FS-ENRS\)/);
    expect(out).toMatch(/Checking the phone system/);
    expect(out.indexOf('Checking… (up to 5 seconds)')).toBeLessThan(out.indexOf('Phone system (FS-ENRS)'));
    expect(out.match(/Check again/g)).toHaveLength(1);
    expect(out).toMatch(/The line checks above come from the contact center/);
  });
});

describe('model', () => {
  it('tones: external PBX by address is fine; failed apply is bad; unapplied change is a warning', () => {
    expect(M.trunkTone({ state: 'by_address', applied: 'applied', problem: false })).toBe('ok');
    expect(M.trunkTone({ state: 'unchecked', applied: 'applied', problem: false })).toBe('off');
    const tile = (trunks) => M.tiles({ ...TENANT, trunks }).find((x) => x.id === 'trunks');
    expect(tile({ available: true, total: 1, up: 0, problems: 0, unchecked: 1, items: [{ state: 'unchecked' }] }))
      .toMatchObject({ value: '0 of 1 connected', sub: '1 not checked (keep-alive off)', tone: 'off' });
    expect(tile({ available: true, total: 2, up: 1, problems: 0, unchecked: 1, items: [{ state: 'signed_in' }, { state: 'unchecked' }] }))
      .toMatchObject({ value: '1 of 2 connected', sub: '1 not checked (keep-alive off)', tone: 'ok' });
    expect(tile({ available: true, total: 2, up: 0, problems: 1, unchecked: 1, items: [{ state: 'not_signed_in', problem: true }, { state: 'unchecked' }] }))
      .toMatchObject({ sub: '1 needs attention', tone: 'bad' });
    expect(M.trunkTone({ state: 'signed_in', applied: 'failed', problem: true })).toBe('bad');
    expect(M.trunkTone({ state: 'signed_in', applied: 'pending', problem: true })).toBe('warn');
    expect(M.trunkTone({ state: 'not_signed_in', applied: 'applied', problem: true })).toBe('bad');
    expect(M.ivrTone({ state: 'failed' })).toBe('bad');
  });
  it('last change: the newest of IVR deploy and trunk apply; shared-file problem wins the sub line', () => {
    expect(M.lastChange(TENANT)).toMatchObject({ what: 'IVR “Main IVR”' });
    const t = M.tiles({ ...TENANT, ivr: { ...TENANT.ivr, sharedFile: { state: 'restored', text: 'The last change was undone automatically; the previous version is running', problem: true } } });
    const last = t.find((x) => x.id === 'last');
    expect(last.tone).toBe('warn');
    expect(last.sub).toMatch(/^IVR call flows: the last change was undone automatically/);
  });
  it('the last-change tile takes the tone of that change: a failed trunk apply is never green', () => {
    const d = { ...TENANT, ivr: { ...TENANT.ivr, last: null, sharedFile: null },
      trunks: { ...TENANT.trunks, lastApplied: { name: 'stc_main', at: '2027-01-01T09:00:00Z', state: 'failed', text: 'The last apply failed' } } };
    expect(M.tiles(d).find((x) => x.id === 'last')).toMatchObject({ value: 'Trunk “stc_main”', tone: 'bad' });
  });
  it('unreadable sources are "Not checked", never healthy', () => {
    const d = { calling: { state: 'ok' }, trunks: { available: false, reason: 'Trunks could not be read.' }, ivr: { available: false, reason: 'IVR deploys could not be read.' },
      attention: [{ tone: 'warn', text: 'Trunks could not be checked.', link: null }, { tone: 'warn', text: 'IVR deploys could not be checked.', link: null }] };
    const t = M.tiles(d);
    expect(t.find((x) => x.id === 'trunks').value).toBe('Not checked');
    expect(t.find((x) => x.id === 'last')).toMatchObject({ value: 'Not checked', tone: 'warn' });
    const out = html(<PhoneSystemBody data={d} />);
    expect(out).not.toMatch(/Nothing needs attention|No deploys yet/);
    expect(out).toMatch(/IVR deploys could not be checked/);
  });
  it('load error words never show raw technical messages', () => {
    expect(M.statusErrorText({ status: 403 })).toMatch(/Only administrators/);
    expect(M.statusErrorText({ status: 429 })).toMatch(/too often/);
    expect(M.statusErrorText({ message: 'Failed to fetch' })).toBe('The phone system status could not be loaded. Please try again.');
  });
  it('when text', () => {
    const now = new Date('2027-01-01T12:00:00');
    expect(M.whenText('2027-01-01T10:05:00', now)).toMatch(/^today /);
    expect(M.whenText(null)).toBe('');
    expect(M.whenText('not a date')).toBe('');
  });
});
