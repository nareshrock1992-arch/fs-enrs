// IVR builder — node moves are layout, not call-flow edits (owner decision 2026-11-30).
// Moving nodes never autosaves; positions are saved when the admin clicks Save
// (Ctrl+S) or ride along with the next real edit. Real reducer + real autosave
// controller + real save payload; only the HTTP call is a recorder.
import { describe, it, expect } from 'vitest';
import { reducer, buildSavePayload } from '../hooks/useIvrGraph.js';
import { createAutosaveController } from '../hooks/autosave.js';

const FLOW = {
  flow_uuid: 'f-layout', draft_hash: 'a'.repeat(32),
  graph: { entry_node_id: 'n1', nodes: { n1: { type: 'say', text: 'Hi', next: 'n2' }, n2: { type: 'hangup' } },
           _layout: { n1: { x: 100, y: 100 }, n2: { x: 400, y: 100 } } },
};

function harness() {
  let state = reducer({}, { type: 'SEED', flow: FLOW });
  const timers = []; const saves = []; const pending = []; let ctl; let hold = false;
  const dispatch = (a) => { state = reducer(state, a); ctl?.schedule(); };
  ctl = createAutosaveController({
    getState: () => state, dispatch,
    save: (_u, s) => {
      saves.push(buildSavePayload(s).graph._layout);
      if (!hold) return Promise.resolve({ flow: { ...FLOW, draft_hash: 'b'.repeat(32) } });
      return new Promise((resolve) => pending.push(() => resolve({ flow: FLOW })));
    },
    setTimer: (fn, delay) => { const t = { fn, delay }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    log: null,
  });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const runTimers = async () => { while (timers.length) { timers.shift().fn(); await tick(); } };
  const move = (id, x, y) => dispatch({ type: 'MOVE_NODE', id, x, y });
  return { get state() { return state; }, saves, timers, pending, dispatch, runTimers, move, tick,
           save: () => ctl.run({ manual: true }), holdSaves: (v) => { hold = v; } };
}

describe('node moves do not autosave', () => {
  it('dragging a node: no save, shows "layout not saved", call flow not dirty', async () => {
    const h = harness();
    h.move('n2', 450, 160);
    await h.runTimers();
    expect(h.saves).toHaveLength(0);
    expect(h.timers).toHaveLength(0);
    expect(h.state.dirty).toBe(false);
    expect(h.state.layoutDirty).toBe(true);
    expect(h.state.nodes.n2).toMatchObject({ x: 450, y: 160 });   // stays on screen
  });

  it('many moves (drag frames, arrow-key nudges): still no save', async () => {
    const h = harness();
    for (let i = 1; i <= 20; i++) h.move('n1', 100 + i, 100);
    await h.runTimers();
    expect(h.saves).toHaveLength(0);
  });

  it('Save click saves the new positions once and clears "layout not saved"', async () => {
    const h = harness();
    h.move('n2', 450, 160);
    await h.save();
    expect(h.saves).toEqual([{ n1: { x: 100, y: 100 }, n2: { x: 450, y: 160 } }]);
    expect(h.state.layoutDirty).toBe(false);
    expect(h.state.dirty).toBe(false);
    expect(h.state.flowMeta.draft_hash).toBe('b'.repeat(32));
  });

  it('positions ride along with the next real edit (one save, both changes)', async () => {
    const h = harness();
    h.move('n2', 450, 160);
    h.dispatch({ type: 'UPDATE_NODE', id: 'n1', patch: { text: 'Hello' } });
    await h.runTimers();
    expect(h.saves).toEqual([{ n1: { x: 100, y: 100 }, n2: { x: 450, y: 160 } }]);
    expect(h.state.layoutDirty).toBe(false);
    expect(h.state.dirty).toBe(false);
  });

  it('a move made while a save is in flight stays "not saved"', async () => {
    const h = harness();
    h.holdSaves(true);
    h.dispatch({ type: 'UPDATE_NODE', id: 'n1', patch: { text: 'Hello' } });
    h.timers.shift().fn(); await h.tick();                 // autosave starts, response held
    h.move('n2', 470, 170);                                // user drags meanwhile
    h.pending.shift()(); await h.tick(); await h.tick();   // response arrives
    expect(h.saves).toHaveLength(1);
    expect(h.state.layoutDirty).toBe(true);                // the drag after the save is not lost silently
    expect(h.state.dirty).toBe(false);
  });

  it('Save with nothing changed sends nothing', async () => {
    const h = harness();
    await h.save();
    expect(h.saves).toHaveLength(0);
  });

  it('reloading the draft (SEED) clears "layout not saved"', () => {
    const h = harness();
    h.move('n2', 450, 160);
    h.dispatch({ type: 'SEED', flow: FLOW });
    expect(h.state.layoutDirty).toBe(false);
  });

  it('real edits still autosave on their own', async () => {
    const h = harness();
    h.dispatch({ type: 'CONNECT', from: 'n1', fromPort: 'next', to: 'n2' });
    h.dispatch({ type: 'UPDATE_NODE', id: 'n2', patch: { nickname: 'Bye' } });
    await h.runTimers();
    expect(h.saves).toHaveLength(1);
    expect(h.state.dirty).toBe(false);
  });
});
