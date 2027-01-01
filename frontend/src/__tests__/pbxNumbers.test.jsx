// PBX REL-1 (browser side): Telephony & routing → Numbers and "Test a number". Who sees the page, the table's plain
// words, every page state (loading, empty, no match, error, FreeSWITCH unreachable, partial check) and the test result.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { renderToStaticMarkup } from 'react-dom/server';

const state = vi.hoisted(() => ({ user: null, activeTenantId: null, activeTenantName: null }));
vi.mock('../store/authStore.js', () => ({ useAuthStore: (sel) => sel(state) }));
vi.mock('../api/client.js', () => ({ api: new Proxy({}, { get: () => new Proxy({}, { get: () => vi.fn(() => new Promise(() => {})) }) }) }));

const { NAV } = await import('../components/layout/navigation.js');
const { visibleNav } = await import('../auth/permissions.js');
const { default: Numbers, NumbersBody, NumberRow, TestResult, TestNumberPanel } = await import('../pages/pbx/Numbers.jsx');
const M = await import('../pages/pbx/numbersModel.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ITEMS = [
  { id: 1, number: '1222', label: 'Medical emergency', tenant: { id: 2, name: 'ZZ Hospital' }, destination: { kind: 'ERS', name: 'Medical response', id: 4 }, managedBy: 'platform', status: 'live' },
  { id: 2, number: '7661', label: 'Reception', tenant: { id: 2, name: 'ZZ Hospital' }, destination: { kind: 'IVR', name: 'Main IVR', id: 9 }, managedBy: 'platform', status: 'live' },
  { id: 3, number: '1333', label: null, tenant: { id: 2, name: 'ZZ Hospital' }, destination: { kind: 'ENS', name: null, id: null }, managedBy: 'platform', status: 'incomplete' },
  { id: 4, number: '7700', label: 'Old line', tenant: { id: 2, name: 'ZZ Hospital' }, destination: { kind: 'ENS', name: 'Fire', id: 1 }, managedBy: 'platform', status: 'inactive' },
  { id: 'server:default:3:+966114102999', number: '+966114102999', label: 'old_fax', tenant: null, destination: { kind: 'SERVER', name: null, id: null }, managedBy: 'server', status: 'read-only' },
];
const body = (props) => renderToStaticMarkup(<NumbersBody items={ITEMS} {...props} />);
const row = (item, platform = true) => renderToStaticMarkup(<table><tbody><NumberRow item={item} platform={platform} onTest={() => {}} /></tbody></table>);

beforeEach(() => { state.user = null; state.activeTenantId = null; state.activeTenantName = null; });

describe('who sees Telephony & routing → Numbers', () => {
  const links = (role) => visibleNav(NAV, { role }).flatMap((n) => (n.children ? n.children.map((c) => c.to) : [n.to]));
  it.each(['SUPER_ADMIN', 'ADMIN'])('%s: in the menu, under Telephony & routing', (role) => {
    expect(links(role)).toContain('/numbers');
    expect(NAV.find((n) => n.label === 'Telephony & routing').children.map((c) => c.label)).toEqual(['Numbers', 'Phone system']);
    expect(M.canSeeNumbers({ role })).toBe(true);
  });
  it.each(['SUPERVISOR', 'OPERATOR', 'VIEWER'])('%s: not in the menu', (role) => {
    expect(links(role)).not.toContain('/numbers');
    expect(M.canSeeNumbers({ role })).toBe(false);
  });
  it('the route is behind the admin guard', () => {
    const app = readFileSync(path.resolve(__dirname, '../App.jsx'), 'utf8');
    expect(app).toMatch(/path="numbers"\s+element=\{<RequireAdmin><Numbers \/><\/RequireAdmin>\}/);
  });
  it('the page renders (loading) with its title, Test a number and Add number (Number Management increment 1)', () => {
    state.user = { id: 1, role: 'ADMIN' };
    const html = renderToStaticMarkup(<Numbers />);
    expect(html).toContain('Numbers');
    expect(html).toContain('Test a number');
    expect(html).toContain('Loading…');
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>(?:(?!<\/button>).)*Add number/);
    expect(html).not.toMatch(/choose a tenant/);
  });
  it('Super Admin in All Tenants mode: Add number is disabled and says to choose a tenant', () => {
    state.user = { id: 1, role: 'SUPER_ADMIN' };
    state.activeTenantId = null;
    const html = renderToStaticMarkup(<Numbers />);
    expect(html).toMatch(/disabled=""[^>]*title="To add a number, choose a tenant at the top of the page\."/);
    expect(html).toMatch(/<p[^>]*>To add a number, choose a tenant at the top of the page\.<\/p>/);   // visible, not only a tooltip
    state.user = { id: 1, role: 'ADMIN' };
  });
});

describe('table', () => {
  it('Super Admin: tenant column, all tenants note, server row read-only and not assigned', () => {
    const html = body({ platform: true });
    expect(html).toContain('You see all tenants');
    expect(html).toContain('>Tenant<');
    expect(html).toContain('5 numbers');
    const srv = row(ITEMS[4]);
    expect(srv).toContain('Found on server — read-only');
    expect(srv).toContain('Not assigned');
    expect(srv).toContain('Read-only');
  });
  it('tenant admin: no tenant column, no tenant note', () => {
    const html = body({ platform: false, items: ITEMS.slice(0, 4) });
    expect(html).not.toContain('>Tenant<');
    expect(html).not.toContain('You see all tenants');
    expect(row(ITEMS[0], false)).not.toContain('ZZ Hospital');
  });
  it('plain words for destinations and status; no field names, no XML', () => {
    expect(row(ITEMS[0])).toContain('ERS response: Medical response');
    expect(row(ITEMS[1])).toContain('IVR: Main IVR');
    expect(row(ITEMS[2])).toContain('ENS broadcast: no longer exists');
    expect(row(ITEMS[2])).toContain('Needs a destination');
    expect(row(ITEMS[3])).toContain('Inactive');
    expect(row(ITEMS[0])).toContain('Live');
    const html = body({ platform: true });
    expect(html).not.toMatch(/ivr_flow_id|ens_configuration_id|emergency_numbers|&lt;extension|destination_number/);
  });
  it('search by number (formatting ignored), label or destination; filter by kind (ERS includes rejoin and open access)', () => {
    expect(M.filterNumbers(ITEMS, { search: '+966 11 410' }).map((i) => i.number)).toEqual(['+966114102999']);
    expect(M.filterNumbers(ITEMS, { search: 'main ivr' }).map((i) => i.number)).toEqual(['7661']);
    expect(M.filterNumbers(ITEMS, { kind: 'ENS' }).map((i) => i.number)).toEqual(['1333', '7700']);
    expect(M.filterNumbers([...ITEMS, { number: '1', destination: { kind: 'REJOIN' } }], { kind: 'ERS' }).map((i) => i.number)).toEqual(['1222', '1']);
    expect(M.destinationFilters(false).map((f) => f.id)).not.toContain('SERVER');
    expect(M.destinationFilters(true).map((f) => f.id)).toContain('SERVER');
  });
});

describe('page states', () => {
  it('loading: skeleton, no empty message', () => {
    const html = body({ items: [], loading: true });
    expect(html).toContain('Loading…');
    expect(html).not.toContain('No numbers are set up yet');
  });
  it('empty: a short sentence that says where numbers are added', () => {
    expect(body({ items: [] })).toContain('No numbers are set up yet. Use Add number to add one.');
  });
  it('no match', () => {
    expect(body({ search: 'zzz-nothing' })).toContain('No numbers match this search.');
  });
  it('error: the reason and Try again', () => {
    const html = body({ items: [], error: 'Network error' });
    expect(html).toContain('The numbers could not be loaded: Network error');
    expect(html).toContain('Try again');
  });
  it('FreeSWITCH unreachable: platform rows still shown, with a plain notice (AC6)', () => {
    const html = body({ platform: true, items: ITEMS.slice(0, 4), serverScan: { complete: false, unavailable: true, reasons: ['FreeSWITCH is not reachable'] } });
    expect(html).toContain('The phone system could not be checked');
    expect(html).toContain('numbers the platform manages are listed as usual');
    expect(html).toContain('7661');
    expect(html).not.toContain('ESL');
  });
  it('partial check: an info note with the reason; complete check: no note', () => {
    expect(body({ platform: true, serverScan: { complete: false, reasons: ['mod_xml_curl is loaded.'] } })).toContain('The check of the phone system was partial');
    expect(M.scanNotice({ complete: true })).toBeNull();
    expect(M.scanNotice(null)).toBeNull();
  });
  it('footer: server rules for ranges of numbers, and a cut-off list', () => {
    expect(body({ platform: true, serverScan: { complete: true, patterns: 2 } })).toContain('2 rules on the server answer a range of numbers');
    expect(body({ truncated: true })).toContain('Only the first 2,000 numbers are shown');
    expect(M.footerText({ serverScan: { patterns: 0 } })).toBe('');
    expect(body({ platform: true, loading: true, items: [], serverScan: { patterns: 2 } })).not.toContain('range of numbers');
  });
  it('the row being tested is highlighted', () => {
    const html = renderToStaticMarkup(<table><tbody><NumberRow item={ITEMS[0]} platform selected onTest={() => {}} /></tbody></table>);
    expect(html).toContain('aria-selected="true"');
  });
  it('a tenant selected: the note names it', () => {
    expect(body({ platform: true, tenantName: 'ZZ Hospital' })).toContain('You see ZZ Hospital');
  });
});

describe('Test a number', () => {
  it('panel renders its field and explains that nothing is dialled or changed', () => {
    const html = renderToStaticMarkup(<TestNumberPanel open initial="" onClose={() => {}} />);
    expect(html).toContain('Where does this number go, and why?');
    expect(html).toContain('Nothing is dialled and nothing is changed');
  });
  it('result: verdict, summary, numbered steps and notices', () => {
    const html = renderToStaticMarkup(<TestResult result={{
      verdict: 'ok', summary: 'Calls to 7661 go to IVR “Main IVR”.',
      steps: [{ text: 'The number is set up on the platform: calls go to IVR “Main IVR”.' }, { text: 'FreeSWITCH finds the rule “enrs_ivr_7661”; FS-ENRS created it.' }],
      notices: ['Some rules depend on the call itself.'], checkedAt: '2027-01-01T10:00:00Z',
    }} />);
    expect(html).toContain('Reaches its destination');
    expect(html).toContain('<ol');
    expect(html).toContain('FS-ENRS created it');
    expect(html).toContain('Some rules depend on the call itself.');
  });
  it.each([
    ['not_found', 'Not set up'], ['not_routed', 'Calls do not arrive'], ['shadowed', 'Answered by another rule'],
    ['unchecked', 'Phone system not checked'], ['out_of_date', 'Needs a new deployment'], ['server', 'Handled on the server'],
    ['inactive', 'Switched off'], ['unlisted', 'Not in the list'],
  ])('verdict %s → %s', (verdict, label) => expect(M.verdictView({ verdict }).label).toBe(label));
  it('input check and error words', () => {
    expect(M.numberInputError('')).toBe('Enter a number to test.');
    expect(M.numberInputError('12a')).toMatch(/digits only/);
    expect(M.numberInputError('+966 11 410 2000')).toBeNull();
    expect(M.testErrorText({ status: 429 })).toMatch(/Too many tests/);
    expect(M.testErrorText({ status: 500 })).toMatch(/could not be run/);
  });
});
