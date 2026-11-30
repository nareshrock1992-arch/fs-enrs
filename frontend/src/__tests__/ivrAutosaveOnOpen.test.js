// KF-26 / IVR-AS-1 — opening, reloading or zooming the IVR builder must NOT save
// the draft. Only real edits save. Drives the real reducer (useIvrGraph.js), the
// real autosave controller (hooks/autosave.js) and the real viewport comparison
// used by FlowCanvas (canvas/viewportSync.js), with injected timers.
import { describe, it, expect } from 'vitest';
import { reducer } from '../hooks/useIvrGraph.js';
import { createAutosaveController } from '../hooks/autosave.js';
import { sameViewport, shouldReportViewport } from '../components/ivr/canvas/viewportSync.js';

const SAVED_VP = { x: 120, y: 80, scale: 0.8 };
const FLOW = {
  flow_uuid: 'f-kf26',
  graph: {
    entry_node_id: 'n1',
    nodes: {
      n1: { type: 'gather', max_digits: 1, branches: { 1: 'n2' } },
      n2: { type: 'hangup' },
    },
    _layout: { n1: { x: 100, y: 100 }, n2: { x: 400, y: 100 } },
    _viewport: SAVED_VP,
  },
};

function harness() {
  let state = reducer({}, { type: 'SEED', flow: FLOW });
  const timers = [];
  const saves = [];
  let ctl;
  const dispatch = (a) => { state = reducer(state, a); ctl?.schedule(); };
  ctl = createAutosaveController({
    getState: () => state,
    dispatch,
    save: (_uuid, s) => { saves.push({ viewport: s.viewport, nodes: s.nodes }); return Promise.resolve(); },
    setTimer: (fn, delay) => { const t = { fn, delay }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    log: null,
  });
  ctl.activate();
  ctl.schedule();
  const runTimers = async () => {
    while (timers.length) { timers.shift().fn(); await new Promise((r) => setTimeout(r, 0)); }
  };
  return { get state() { return state; }, timers, saves, dispatch, runTimers, reseed: () => dispatch({ type: 'SEED', flow: FLOW }) };
}

// Emulates FlowCanvas's viewport effects: baseline = initial transform, restore
// sets the known viewport, and the debounce compares at the moment it fires.
function canvasSim(onViewportChange) {
  let known = { x: 40, y: 40, scale: 1 };   // useZoomPan initial transform
  let current = { ...known };
  let pending = false;
  return {
    restore(vp) { known = { ...vp }; current = { ...vp }; },
    setTransform(vp) { current = { ...vp }; if (shouldReportViewport(known, current)) pending = true; },
    fireDebounce() {
      if (!pending) return; pending = false;
      if (!shouldReportViewport(known, current)) return;
      known = { ...current }; onViewportChange(known);
    },
  };
}

describe('KF-26 — viewing is not editing', () => {
  it('opening the builder (seed + restored viewport) sends no save', async () => {
    const h = harness();
    const c = canvasSim((vp) => h.dispatch({ type: 'MOVE_VIEWPORT', viewport: vp }));
    // Same commit as the restore: notify effect sees the initial transform first.
    c.setTransform({ x: 40, y: 40, scale: 1 });
    c.restore(h.state.viewport);
    c.fireDebounce();
    await h.runTimers();
    expect(h.state.dirty).toBe(false);
    expect(h.saves).toHaveLength(0);
  });

  it('a reload (second seed) sends no save', async () => {
    const h = harness();
    h.reseed();
    h.dispatch({ type: 'MOVE_VIEWPORT', viewport: { ...SAVED_VP } }); // old echo path
    await h.runTimers();
    expect(h.state.dirty).toBe(false);
    expect(h.saves).toHaveLength(0);
  });

  it('a flow with no saved viewport sends no save on open', async () => {
    const h = harness();
    const c = canvasSim((vp) => h.dispatch({ type: 'MOVE_VIEWPORT', viewport: vp }));
    c.setTransform({ x: 40, y: 40, scale: 1 }); // default transform, never restored
    c.fireDebounce();
    await h.runTimers();
    expect(h.saves).toHaveLength(0);
  });

  it('user pan/zoom does not save by itself, but is kept for the next real edit', async () => {
    const h = harness();
    h.dispatch({ type: 'MOVE_VIEWPORT', viewport: { x: 300, y: 10, scale: 1.2 } });
    await h.runTimers();
    expect(h.state.dirty).toBe(false);
    expect(h.saves).toHaveLength(0);
    expect(h.state.viewport).toEqual({ x: 300, y: 10, scale: 1.2 });

    h.dispatch({ type: 'UPDATE_NODE', id: 'n2', patch: { nickname: 'End call' } });
    await h.runTimers();
    expect(h.saves).toHaveLength(1);
    expect(h.saves[0].viewport).toEqual({ x: 300, y: 10, scale: 1.2 });
  });

  it('clicking a node without moving it sends no save', async () => {
    const h = harness();
    h.dispatch({ type: 'MOVE_NODE', id: 'n1', x: 100, y: 100 });
    h.dispatch({ type: 'SET_SELECTED', id: 'n1' });
    await h.runTimers();
    expect(h.saves).toHaveLength(0);
  });

  it('a real edit sends exactly one save and leaves the draft clean', async () => {
    const h = harness();
    h.dispatch({ type: 'UPDATE_NODE', id: 'n1', patch: { max_digits: 2 } });
    await h.runTimers();
    expect(h.saves).toHaveLength(1);
    expect(h.saves[0].nodes.n1.max_digits).toBe(2);
    expect(h.state.dirty).toBe(false);
  });

  it('pan during an edit does not cause an extra save', async () => {
    const h = harness();
    h.dispatch({ type: 'UPDATE_NODE', id: 'n1', patch: { max_digits: 3 } });
    h.dispatch({ type: 'MOVE_VIEWPORT', viewport: { x: 1, y: 2, scale: 1 } });
    await h.runTimers();
    expect(h.saves).toHaveLength(1);
  });
});

describe('KF-26 — viewport comparison', () => {
  it('treats float noise as the same viewport', () => {
    expect(sameViewport({ x: 120, y: 80, scale: 0.8 }, { x: 120.2, y: 79.9, scale: 0.8001 })).toBe(true);
    expect(sameViewport({ x: 120, y: 80, scale: 0.8 }, { x: 125, y: 80, scale: 0.8 })).toBe(false);
    expect(sameViewport({ x: 0, y: 0, scale: 1 }, { x: 0, y: 0, scale: 1.1 })).toBe(false);
    expect(sameViewport(null, null)).toBe(true);
    expect(sameViewport(null, { x: 0, y: 0, scale: 1 })).toBe(false);
  });
  it('reports only real changes', () => {
    expect(shouldReportViewport(SAVED_VP, { ...SAVED_VP })).toBe(false);
    expect(shouldReportViewport(SAVED_VP, { ...SAVED_VP, x: 200 })).toBe(true);
    expect(shouldReportViewport(SAVED_VP, null)).toBe(false);
  });
  it('identical MOVE_VIEWPORT leaves the reducer state untouched', () => {
    const s = reducer({}, { type: 'SEED', flow: FLOW });
    expect(reducer(s, { type: 'MOVE_VIEWPORT', viewport: { ...SAVED_VP } })).toBe(s);
  });
});
