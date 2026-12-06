import { describe, it, expect, vi, beforeEach } from 'vitest';

// M4c UI: "Check opening hours" IVR step (schedule picker, 4 exits, canvas
// subtitle) and the ENS "When to call" form logic. The schedules API is mocked.
const schedulesApi = vi.hoisted(() => vi.fn());
vi.mock('../api/client.js', () => ({ api: { ivr: { schedules: schedulesApi } } }));

import {
  loadSchedules, resetScheduleCache, schedulePickerModel, scheduleIdOf, scheduleName,
} from '../hooks/useScheduleOptions.js';
import { getPortsForNode, getPortKeysForNode, FIXED_BRANCH_KEYS } from '../components/ivr/canvas/nodePorts.js';
import { nodeSubtitleLines } from '../components/ivr/canvas/nodeSubtitle.js';
import { NODE_DEFAULTS, deriveEdges } from '../hooks/useIvrGraph.js';
import {
  callWindowFromConfig, callWindowPayload, callWindowError,
} from '../pages/ens/ensCallWindow.js';

const LIST = [
  { id: 1, name: 'Main office hours', time_zone: 'Asia/Riyadh' },
  { id: 2, name: 'Saudi branch', time_zone: '' },
];

beforeEach(() => { schedulesApi.mockReset(); resetScheduleCache(); });

describe('schedule list (GET /api/v1/ivr/schedules)', () => {
  it('reads { schedules } and keeps ids as numbers', async () => {
    schedulesApi.mockResolvedValueOnce({ schedules: [{ id: '7', name: 'Night', time_zone: 'UTC' }] });
    expect(await loadSchedules()).toEqual([{ id: 7, name: 'Night', time_zone: 'UTC' }]);
  });

  it('a 503 rejects (picker shows "unavailable"); concurrent callers share one request', async () => {
    schedulesApi.mockRejectedValueOnce(Object.assign(new Error('SCHEDULES_UNAVAILABLE'), { status: 503 }));
    const a = loadSchedules(); const b = loadSchedules();
    await expect(a).rejects.toMatchObject({ status: 503 });
    await expect(b).rejects.toMatchObject({ status: 503 });
    expect(schedulesApi).toHaveBeenCalledTimes(1);
    // Try again makes a new request.
    schedulesApi.mockResolvedValueOnce({ schedules: LIST });
    expect(await loadSchedules()).toHaveLength(2);
    expect(schedulesApi).toHaveBeenCalledTimes(2);
  });
});

describe('schedule picker states', () => {
  it('loading', () => {
    const m = schedulePickerModel({ options: [], loading: true, value: undefined });
    expect(m.placeholder).toBe('Loading schedules…');
    expect(m.items).toEqual([]);
    expect(m.message).toBe('');
  });

  it('loaded: lists names (with time zone when known)', () => {
    const m = schedulePickerModel({ options: LIST, value: 1 });
    expect(m.placeholder).toBe('Choose opening hours…');
    expect(m.items).toEqual([
      { value: '1', label: 'Main office hours (Asia/Riyadh)' },
      { value: '2', label: 'Saudi branch' },
    ]);
    expect(m.canRetry).toBe(false);
  });

  it('saved id not in the list → "Schedule #<id> (not found)"', () => {
    const m = schedulePickerModel({ options: LIST, value: 9 });
    expect(m.items[0]).toEqual({ value: '9', label: 'Schedule #9 (not found)' });
  });

  it('503: message + retry, and the saved choice is kept', () => {
    const m = schedulePickerModel({ options: [], unavailable: true, value: 4 });
    expect(m.message).toBe('Schedules unavailable — try again');
    expect(m.canRetry).toBe(true);
    expect(m.items).toEqual([{ value: '4', label: 'Schedule #4 (saved choice)' }]);
  });

  it('503 after an earlier good list keeps the last list', () => {
    const m = schedulePickerModel({ options: LIST, unavailable: true, value: 2 });
    expect(m.items.map(i => i.value)).toEqual(['1', '2']);
    expect(m.canRetry).toBe(true);
  });

  it('no schedules yet → says where to make one', () => {
    const m = schedulePickerModel({ options: [], value: undefined });
    expect(m.placeholder).toBe('No schedules yet');
    expect(m.message).toMatch(/Business hours/);
  });

  it('stores a number; empty means nothing chosen', () => {
    expect(scheduleIdOf('3')).toBe(3);
    expect(scheduleIdOf(3)).toBe(3);
    expect(scheduleIdOf('')).toBeNull();
    expect(scheduleIdOf(undefined)).toBeNull();
    expect(scheduleIdOf('abc')).toBeNull();
    expect(scheduleIdOf(0)).toBeNull();
  });
});

describe('Check opening hours on the canvas', () => {
  const portLabels = { open: 'Open', closed: 'Closed', holiday: 'Holiday', cant_check: "Can't check" };

  it('shows all four exits before anything is connected (registry declares no branchKeys)', () => {
    const node = { id: 'n1', type: 'business_hours', branches: {} };
    expect(getPortsForNode(node, 'branches', undefined, portLabels)).toEqual([
      { key: 'open', label: 'Open' },
      { key: 'closed', label: 'Closed' },
      { key: 'holiday', label: 'Holiday' },
      { key: 'cant_check', label: "Can't check" },
    ]);
    // Same keys for the canvas positioning math, even with no branches object.
    expect(getPortKeysForNode({ id: 'n1', type: 'business_hours' }, 'branches')).toEqual(FIXED_BRANCH_KEYS.business_hours);
    // Same result when the registry declares the keys itself.
    expect(getPortKeysForNode({ id: 'n1', type: 'business_hours', branches: { closed: 'x' } }, 'branches', FIXED_BRANCH_KEYS.business_hours))
      .toEqual(['open', 'closed', 'holiday', 'cant_check']);
  });

  it('new step starts with the four exits unconnected; only wired exits become edges', () => {
    expect(NODE_DEFAULTS.business_hours.branches).toEqual({ open: '', closed: '', holiday: '', cant_check: '' });
    const edges = deriveEdges({ n1: { type: 'business_hours', branches: { open: 'menu', closed: '', holiday: '', cant_check: '' } } });
    expect(edges).toEqual([{ id: 'n1__open', from: 'n1', fromPort: 'open', to: 'menu' }]);
  });

  it('other branch nodes are unchanged (rest_api declared keys, free-form keys)', () => {
    expect(getPortKeysForNode({ type: 'rest_api', branches: {} }, 'branches', ['success', 'timeout'])).toEqual(['success', 'timeout']);
    expect(getPortKeysForNode({ type: 'ers_overflow_check', branches: { primary: '', full: '' } }, 'branches')).toEqual(['primary', 'full']);
  });

  it('subtitle shows the schedule name', () => {
    const cfg = { type: 'business_hours', label: 'Check opening hours' };
    const resolvers = { schedule: id => scheduleName(LIST, id) };
    expect(nodeSubtitleLines({ type: 'business_hours', schedule_id: 1 }, cfg, resolvers).primary).toBe('Main office hours');
    expect(nodeSubtitleLines({ type: 'business_hours', schedule_id: 9 }, cfg, resolvers).primary).toBe('Schedule #9');
  });

  it("a registry summaryTemplate wins over the built-in one", () => {
    const cfg = { summaryTemplate: 'Hours: ${schedule_id}', summaryResolve: { schedule_id: 'schedule' } };
    expect(nodeSubtitleLines({ type: 'business_hours', schedule_id: 2 }, cfg, { schedule: id => scheduleName(LIST, id) }).primary)
      .toBe('Hours: Saudi branch');
  });
});

describe('ENS "When to call"', () => {
  it('existing configurations without the fields read as "Any time"', () => {
    expect(callWindowFromConfig({ id: 5, name: 'Old' })).toEqual({ call_window: 'any', schedule_id: '' });
    expect(callWindowFromConfig({ call_window: null, schedule_id: null })).toEqual({ call_window: 'any', schedule_id: '' });
  });

  it('a saved "hours" choice loads with its schedule', () => {
    expect(callWindowFromConfig({ call_window: 'hours', schedule_id: 3 })).toEqual({ call_window: 'hours', schedule_id: 3 });
  });

  it('sends call_window + schedule_id', () => {
    expect(callWindowPayload({ call_window: 'any', schedule_id: 3 })).toEqual({ call_window: 'any', schedule_id: null });
    expect(callWindowPayload({ call_window: 'hours', schedule_id: '3' })).toEqual({ call_window: 'hours', schedule_id: 3 });
  });

  it('"Only during opening hours" needs a schedule before saving', () => {
    expect(callWindowError({ call_window: 'hours', schedule_id: '' })).toMatch(/Choose which opening hours/);
    expect(callWindowError({ call_window: 'hours', schedule_id: 2 })).toBe('');
    expect(callWindowError({ call_window: 'any', schedule_id: '' })).toBe('');
  });

  it('only "any" and "hours" are ever sent; an unknown value reads as Any time', () => {
    expect(callWindowFromConfig({ call_window: 'weird', schedule_id: 3 })).toEqual({ call_window: 'any', schedule_id: '' });
    expect(callWindowPayload({})).toEqual({ call_window: 'any', schedule_id: null });
  });
});
