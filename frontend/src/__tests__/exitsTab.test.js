import { describe, it, expect } from 'vitest';
import { exitRows } from '../components/ivr/panels/ExitsTab.jsx';

describe('Exits tab rows', () => {
  it('lists every outcome with its current destination (or none)', () => {
    const node = { id: 'a', type: 'rest_api' };
    const cfg = { ports: 'branches', branchKeys: ['success', 'http_error'] };
    const rows = exitRows(node, cfg, [{ from: 'a', fromPort: 'success', to: 'b' }, { from: 'x', fromPort: 'http_error', to: 'c' }]);
    expect(rows.map(r => [r.key, r.target])).toEqual([['success', 'b'], ['http_error', '']]);
  });

  it('a step with no exits has no rows', () => {
    expect(exitRows({ id: 'h', type: 'hangup' }, { ports: 'none' }, [])).toEqual([]);
  });
});
