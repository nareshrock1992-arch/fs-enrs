// Number Management increment 1b: the history of one number, in the admin's words.
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('../store/authStore.js', () => ({ useAuthStore: (sel) => sel({ user: { role: 'ADMIN' } }) }));
vi.mock('../api/client.js', () => ({ api: new Proxy({}, { get: () => new Proxy({}, { get: () => vi.fn(() => new Promise(() => {})) }) }) }));

const { historyLines, changePhrases } = await import('../pages/pbx/numberHistoryModel.js');
const { NumberHistoryList } = await import('../pages/pbx/Numbers.jsx');

const at = '2027-01-01T17:05:00Z';
const e = (id, action, details = {}, who = 'admin@a.test') => ({ id, action, details, created_at: at, user_email: who });

describe('history lines', () => {
  it('added, changed, switched, removed, added again', () => {
    const lines = historyLines([
      e(1, 'number.added', { changes: { type: [null, 'IVR'], ivr_flow_id: [null, { id: '10', name: 'Main' }] } }),
      e(2, 'number.changed', { changes: { description: ['One', 'Two'] } }),
      e(3, 'number.switched_off'),
      e(4, 'number.switched_on'),
      e(5, 'number.changed', { changes: { type: ['IVR', 'ENS'], ivr_flow_id: [{ id: '10', name: 'Main' }, null],
        ens_configuration_id: [null, { id: '5', name: 'Fire' }] } }),
      e(6, 'number.removed', { previous: { type: 'ENS' } }),
      e(7, 'number.revived', { previous: { type: 'ENS' } }, null),
    ]);
    expect(lines.map((l) => l.text)).toEqual([
      'Added · calls go to IVR “Main”',
      'label “One” → “Two”',
      'Switched off',
      'Switched on',
      'calls go to: IVR “Main” → ENS broadcast “Fire”',
      'Removed',
      'Added again (it had been removed)',
    ]);
    expect(lines[0].who).toBe('admin@a.test');
    expect(lines[6].who).toBe('Platform');
  });

  it('phrases for several fields at once; an empty label reads "none"; unknown actions stay neutral', () => {
    expect(changePhrases({ number: ['1', '2'], description: ['A', null], is_active: [true, false] }))
      .toEqual(['number 1 → 2', 'label “A” → none', 'switched off']);
    expect(changePhrases({ ivr_flow_id: [{ id: '1', name: 'Old' }, { id: '2', name: 'New' }] }))
      .toEqual(['calls go to: changed']);                       // no type in the change: kind unknown, no guess
    expect(historyLines([e(9, 'number.something_else')])[0].text).toBe('Changed');
  });
});

describe('history list', () => {
  it('loading, empty, failed and filled states', () => {
    expect(renderToStaticMarkup(<NumberHistoryList loading />)).toContain('Loading…');
    expect(renderToStaticMarkup(<NumberHistoryList />)).toContain('No changes recorded yet.');
    expect(renderToStaticMarkup(<NumberHistoryList failed />)).toContain('The history could not be loaded.');
    const html = renderToStaticMarkup(<NumberHistoryList entries={[e(1, 'number.switched_off')]} />);
    expect(html).toContain('Recent changes');
    expect(html).toContain('Switched off');
    expect(html).toContain('admin@a.test');
  });
});
