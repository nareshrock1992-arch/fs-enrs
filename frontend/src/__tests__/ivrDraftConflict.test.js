// IVR draft conflict check (KF-26 follow-up) — builder side. Real reducer, real
// autosave controller and the real save-payload builder; only the HTTP call is a
// recorder that answers like the server (200 with a new draft_hash, or 409).
import { describe, it, expect } from 'vitest';
import { reducer, buildSavePayload } from '../hooks/useIvrGraph.js';
import { createAutosaveController, draftConflictOf } from '../hooks/autosave.js';

const H0 = 'a'.repeat(32), H1 = 'b'.repeat(32), H2 = 'c'.repeat(32);
const FLOW = {
  flow_uuid: 'f-dc', name: 'Flow', draft_hash: H0,
  graph: { entry_node_id: 'n1', nodes: { n1: { type: 'say', text: 'Hi', next: 'n2' }, n2: { type: 'hangup' } },
           _layout: { n1: { x: 100, y: 100 }, n2: { x: 400, y: 100 } } },
};
const conflict409 = () => Object.assign(new Error('DRAFT_CONFLICT'), {
  status: 409,
  data: { error: 'DRAFT_CONFLICT', message: 'This draft was changed in another window or by another user since you opened it.',
          updated_at: '2026-11-30T07:06:26.377Z', updated_by_email: 'other@test.local' },
});

function harness(answers) {
  let state = reducer({}, { type: 'SEED', flow: FLOW });
  const timers = []; const sent = []; let ctl;
  const dispatch = (a) => { state = reducer(state, a); ctl?.schedule(); };
  ctl = createAutosaveController({
    getState: () => state, dispatch,
    save: (_u, s) => { const body = buildSavePayload(s); sent.push(body); const a = answers.shift();
      return a instanceof Error ? Promise.reject(a) : Promise.resolve({ flow: { ...FLOW, draft_hash: a } }); },
    setTimer: (fn, delay) => { const t = { fn, delay }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    log: null,
  });
  let n = 0;
  const edit = () => dispatch({ type: 'UPDATE_NODE', id: 'n1', patch: { text: `Hi ${++n}` } });
  const runTimers = async () => { while (timers.length) { timers.shift().fn(); await new Promise((r) => setTimeout(r, 0)); } };
  const fireOne = async () => { const t = timers.shift(); if (t) { t.fn(); await new Promise((r) => setTimeout(r, 0)); } };
  return { get state() { return state; }, sent, timers, dispatch, edit, runTimers, fireOne };
}

describe('draft conflict — save payload', () => {
  it('sends the fingerprint of the loaded draft', () => {
    const s = reducer({}, { type: 'SEED', flow: FLOW });
    expect(buildSavePayload(s).expected_draft_hash).toBe(H0);
  });
  it('sends no fingerprint when the server gave none (old backend) — old behaviour', () => {
    const s = reducer({}, { type: 'SEED', flow: { ...FLOW, draft_hash: undefined } });
    expect(buildSavePayload(s)).not.toHaveProperty('expected_draft_hash');
    expect(buildSavePayload(s).graph.nodes.n1.text).toBe('Hi');
  });
});

describe('draft conflict — builder flow', () => {
  it('each save carries the fingerprint returned by the previous save', async () => {
    const h = harness([H1, H2]);
    h.edit(); await h.runTimers();
    h.edit(); await h.runTimers();
    expect(h.sent.map((b) => b.expected_draft_hash)).toEqual([H0, H1]);
    expect(h.state.flowMeta.draft_hash).toBe(H2);
    expect(h.state.dirty).toBe(false);
  });

  it('409 DRAFT_CONFLICT: not saved, stays dirty, autosave pauses, banner info set, fingerprint unchanged', async () => {
    const h = harness([conflict409()]);
    h.edit(); await h.runTimers();
    expect(h.sent).toHaveLength(1);
    expect(h.state.dirty).toBe(true);
    expect(h.state.saveConflict).toEqual({ updatedAt: '2026-11-30T07:06:26.377Z', updatedBy: 'other@test.local' });
    expect(h.state.saveError).toMatch(/NOT saved/);
    expect(h.timers).toHaveLength(0);                 // no automatic retry against the server
    expect(h.state.flowMeta.draft_hash).toBe(H0);
  });

  it('after a conflict, further edits are never forced through (nothing is sent until reload — KF-32 F7)', async () => {
    const h = harness([conflict409(), conflict409()]);
    h.edit(); await h.runTimers();
    h.edit(); await h.runTimers();
    expect(h.sent.map((b) => b.expected_draft_hash)).toEqual([H0]);
    expect(h.state.saveConflict).not.toBe(null);
    expect(h.state.dirty).toBe(true);
  });

  it('the conflict warning stays up after a conflict save error (no later save replaces it)', async () => {
    const h = harness([conflict409(), new TypeError('Failed to fetch')]);
    h.edit(); await h.fireOne();                       // save 1 → 409 conflict
    h.edit(); await h.fireOne();                       // no save while the conflict is shown
    expect(h.sent).toHaveLength(1);
    expect(h.timers).toHaveLength(0);
    expect(h.state.saveConflict).toEqual({ updatedAt: '2026-11-30T07:06:26.377Z', updatedBy: 'other@test.local' });
  });

  it('reload (fresh SEED) clears the conflict and adopts the latest fingerprint', async () => {
    const h = harness([conflict409(), H2]);
    h.edit(); await h.runTimers();
    h.dispatch({ type: 'SEED', flow: { ...FLOW, draft_hash: H1 } });
    expect(h.state.saveConflict).toBe(null);
    expect(h.state.dirty).toBe(false);
    h.edit(); await h.runTimers();
    expect(h.sent[1].expected_draft_hash).toBe(H1);
    expect(h.state.flowMeta.draft_hash).toBe(H2);
  });

  it('rename / test-flag responses do not move the fingerprint', () => {
    let s = reducer({}, { type: 'SEED', flow: FLOW });
    s = reducer(s, { type: 'UPDATE_META', patch: { ...FLOW, name: 'Renamed', draft_hash: H2, graph: { nodes: {} } } });
    expect(s.flowMeta.name).toBe('Renamed');
    expect(s.flowMeta.draft_hash).toBe(H0);
  });

  it('only a 409 with DRAFT_CONFLICT is treated as a conflict', () => {
    expect(draftConflictOf(conflict409())).not.toBe(null);
    expect(draftConflictOf(Object.assign(new Error('x'), { status: 409, data: { error: 'MEDIA_DELETED' } }))).toBe(null);
    expect(draftConflictOf(Object.assign(new Error('x'), { status: 500 }))).toBe(null);
    expect(draftConflictOf(new TypeError('Failed to fetch'))).toBe(null);
  });
});
