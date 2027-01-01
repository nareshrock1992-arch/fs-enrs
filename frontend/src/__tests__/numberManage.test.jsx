// Number Management increment 1 (browser side): the add / edit form rules and the actions in the test panel.
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('../store/authStore.js', () => ({ useAuthStore: (sel) => sel({ user: { role: 'ADMIN' } }) }));
vi.mock('../api/client.js', () => ({ api: new Proxy({}, { get: () => new Proxy({}, { get: () => vi.fn(() => new Promise(() => {})) }) }) }));

const M = await import('../pages/pbx/numberFormModel.js');
const { NumberActions, TestNumberPanel } = await import('../pages/pbx/Numbers.jsx');
const { default: NumberForm } = await import('../pages/pbx/NumberForm.jsx');

const IVR_ITEM = { id: 7, number: '1222', label: 'Medical', status: 'live', managedBy: 'platform', destination: { kind: 'IVR', id: 10, name: 'Main' } };

describe('form model', () => {
  it('empty form and the form of an existing number', () => {
    expect(M.initialForm()).toEqual({ number: '', label: '', kind: 'IVR', destinationId: '', active: true, initialKind: null });
    expect(M.initialForm(IVR_ITEM)).toEqual({ number: '1222', label: 'Medical', kind: 'IVR', destinationId: '10', active: true, initialKind: 'IVR' });
    expect(M.initialForm({ ...IVR_ITEM, status: 'inactive', destination: { kind: 'REJOIN', id: 3, name: 'R' } }))
      .toMatchObject({ kind: 'REJOIN', destinationId: '3', active: false });
  });

  it('errors in the admin\'s words; same characters as the server', () => {
    expect(M.formError({ number: '', destinationId: '1' })).toBe('Enter the number.');
    expect(M.formError({ number: '12 34', destinationId: '1' })).toMatch(/no spaces/);
    expect(M.formError({ number: '1.*', destinationId: '1' })).toMatch(/digits, letters/);
    expect(M.formError({ number: '+96611', kind: 'ENS', destinationId: '' })).toBe('Choose the ENS broadcast that answers this number.');
    expect(M.formError({ number: '*99', kind: 'IVR', destinationId: '4' })).toBeNull();
  });

  it('payload sends only the link of the chosen kind (the server clears the others)', () => {
    expect(M.payloadOf({ number: ' 1222 ', label: '', kind: 'ENS', destinationId: '5', active: false }))
      .toEqual({ number: '1222', type: 'ENS', ens_configuration_id: 5, description: null, is_active: false });
    expect(M.payloadOf({ number: '7', label: ' Rejoin ', kind: 'OPEN_ACCESS', destinationId: '9', active: true }))
      .toEqual({ number: '7', type: 'OPEN_ACCESS', ers_configuration_id: 9, description: 'Rejoin', is_active: true });
    // editing the label of an existing number: no type in the body, so its type never changes by accident
    const edit = { ...M.initialForm(IVR_ITEM), label: 'New label' };
    expect(M.payloadOf(edit)).toEqual({ number: '1222', ivr_flow_id: 10, description: 'New label', is_active: true });
    expect(M.payloadOf({ ...edit, kind: 'ENS', destinationId: '5' }))
      .toEqual({ number: '1222', type: 'ENS', ens_configuration_id: 5, ivr_flow_id: null, ers_configuration_id: null, description: 'New label', is_active: true });
    // QA: an ERS number answered by an IVR shows as IVR; moving it to its stored type ERS must still drop the IVR link
    expect(M.payloadOf({ ...edit, kind: 'ERS', destinationId: '3' })).toMatchObject({ type: 'ERS', ers_configuration_id: 3, ivr_flow_id: null, ens_configuration_id: null });
    // a new number sends no empty links
    expect(M.payloadOf({ ...M.initialForm(), number: '9', destinationId: '1' })).not.toHaveProperty('ens_configuration_id');
  });

  it('destination options follow the kind, sorted by name', () => {
    const lists = { ivr: [{ id: 2, name: 'Zed' }, { id: 1, name: 'Alpha' }], ens: [{ id: 5, name: 'Fire' }], ers: [] };
    expect(M.destinationOptions('IVR', lists)).toEqual([{ value: '1', label: 'Alpha' }, { value: '2', label: 'Zed' }]);
    expect(M.destinationOptions('ENS', lists)).toEqual([{ value: '5', label: 'Fire' }]);
    expect(M.destinationOptions('REJOIN', lists)).toEqual([]);
    expect(M.destinationOptions('IVR', null)).toEqual([]);
  });

  it('who may change numbers', () => {
    expect(M.editState({ role: 'ADMIN', tenantSelected: true })).toEqual({ can: true, why: null });
    expect(M.editState({ role: 'SUPERVISOR', tenantSelected: true }).can).toBe(false);
    expect(M.editState({ role: 'SUPER_ADMIN', tenantSelected: false })).toEqual({ can: false, why: 'To add a number, choose a tenant at the top of the page.' });
    // GOVERNANCE: Super Admin edits any tenant's number in All Tenants mode; only adding needs a tenant
    expect(M.editState({ role: 'SUPER_ADMIN', tenantSelected: false }, IVR_ITEM)).toEqual({ can: true, why: null });
    expect(M.editState({ role: 'SUPER_ADMIN', tenantSelected: true }, { managedBy: 'server' }))
      .toEqual({ can: false, why: 'Set up directly on the server: change it there.' });
  });

  it('save errors never show the raw server message', () => {
    expect(M.saveErrorText({ status: 409, message: 'duplicate key value violates unique constraint "x"' })).toBe('This number is already in use.');
    expect(M.saveErrorText({ status: 403 })).toMatch(/another tenant/);
    expect(M.saveErrorText({ status: 500, message: 'relation "emergency_numbers" does not exist' })).toBe('The number could not be saved. Please try again.');
  });
});

describe('which record the actions change', () => {
  const items = [
    { id: 1, number: '1222', managedBy: 'platform' }, { id: 2, number: '1222', managedBy: 'platform' },
    { id: 3, number: '3000', managedBy: 'platform' }, { id: null, number: '9999', managedBy: 'server' },
  ];
  it('the tested number, not the one the panel was opened for; the clicked row wins among same-number records', () => {
    expect(M.recordFor(items, '3000', 1)).toMatchObject({ id: 3 });      // opened on 1222, then tested 3000
    expect(M.recordFor(items, '1222', 2)).toMatchObject({ id: 2 });
    expect(M.recordFor(items, '1222', null)).toBeNull();                // ambiguous: no actions rather than the wrong one
    expect(M.recordFor(items, '9999', null)).toBeNull();                // server number: read-only
    expect(M.recordFor(items, null, 1)).toBeNull();
    expect(M.recordFor(items, '4444', null)).toBeNull();
  });
});

describe('panel actions', () => {
  it('Edit, Switch off, Remove for a live platform number; Switch on when it is off', () => {
    const html = renderToStaticMarkup(<NumberActions item={IVR_ITEM} state={{ can: true }} />);
    expect(html).toMatch(/Edit/); expect(html).toMatch(/Switch off/); expect(html).toMatch(/Remove/);
    expect(renderToStaticMarkup(<NumberActions item={{ ...IVR_ITEM, status: 'inactive' }} state={{ can: true }} />)).toMatch(/Switch on/);
  });

  it('no buttons when the number cannot be changed: the reason instead', () => {
    const html = renderToStaticMarkup(<NumberActions item={IVR_ITEM} state={{ can: false, why: 'Set up directly on the server: change it there.' }} />);
    expect(html).not.toMatch(/<button/);
    expect(html).toContain('Set up directly on the server');
  });

  it('the test panel shows the note after a change and the actions bar', () => {
    const html = renderToStaticMarkup(
      <TestNumberPanel open initial="" onClose={() => {}} note="Saved. This is where calls to 1222 go now." actions={<span>ACTIONS</span>} />);
    expect(html).toContain('Saved. This is where calls to 1222 go now.');
    expect(html).toContain('ACTIONS');
  });
});

describe('form panel', () => {
  it('add: empty fields, the five destination kinds, and the note that trunks are not destinations', () => {
    const html = renderToStaticMarkup(<NumberForm open onClose={() => {}} />);
    expect(html).toContain('Add a number');
    for (const k of ['IVR call flow', 'ENS broadcast', 'ERS emergency response', 'ERS rejoin a call', 'ERS open access']) expect(html).toContain(k);
    expect(html).toMatch(/A trunk is the line calls arrive\s+on, not where they go/);
    expect(html).toContain('Loading…');
  });
  it('edit: title names the number', () => {
    expect(renderToStaticMarkup(<NumberForm open item={IVR_ITEM} onClose={() => {}} />)).toContain('Edit 1222');
  });
});
