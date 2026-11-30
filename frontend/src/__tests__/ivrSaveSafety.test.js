// IVR builder save / restore / publish safety (KF-29 .. KF-32, PR #5 review).
// Real reducer + real autosave controller + real save payload. The "server" is a
// fake that applies the backend rule: the expected draft hash must equal the
// stored hash, EXCEPT a replay of the identical graph (a retry after a lost
// reply), which is accepted (backend part of KF-29).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { reducer, buildSavePayload } from '../hooks/useIvrGraph.js';
import {
  createAutosaveController, describePublishFailure, PUBLISH_CONFLICT_MESSAGE, PUBLISH_FAILED_MESSAGE,
  publishBlockedReason, canonicalJson,
} from '../hooks/autosave.js';

const H0 = '0'.repeat(32);
const hashN = (n) => String(n).padStart(32, '0');
const FLOW = {
  flow_uuid: 'f-safe', name: 'ZZ TEST save safety', draft_hash: H0,
  graph: { entry_node_id: 'n1', nodes: { n1: { type: 'say', text: 'Hi', next: 'n2' }, n2: { type: 'hangup' } },
           _layout: { n1: { x: 100, y: 100 }, n2: { x: 400, y: 100 } } },
};
const V1_GRAPH = { entry_node_id: 'n1', nodes: { n1: { type: 'say', text: 'Old v1', next: 'n2' }, n2: { type: 'hangup' } },
                   _layout: { n1: { x: 10, y: 10 }, n2: { x: 20, y: 20 } } };
const conflict409 = () => Object.assign(new Error('DRAFT_CONFLICT'), {
  status: 409,
  data: { error: 'DRAFT_CONFLICT', message: 'This draft was changed in another window or by another user since you opened it.',
          updated_at: '2026-11-30T07:06:26.377Z', updated_by_email: 'other@test.local' },
});

// jsonb does not keep key order: the stored draft comes back with keys reordered.
const reverseKeys = (v) => (v && typeof v === 'object' && !Array.isArray(v))
  ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reverseKeys(v[k])])) : v;

// renderLag: like React, getState() (stateRef) only sees a dispatch after the next render.
function harness({ recover = false, renderLag = false } = {}) {
  let state = reducer({}, { type: 'SEED', flow: FLOW });
  let rendered = state;
  const server = { hash: H0, n: 0, writes: 0, gets: 0, graph: JSON.stringify(FLOW.graph), afterGet: null };
  const timers = []; const sent = []; const held = []; let ctl;
  let mode = 'ok';          // 'ok' | 'hold' | 'hold-commit-lost' | 'commit-then-network-error' | 'network-error'
  const dispatch = (a) => {
    state = reducer(state, a);
    if (renderLag) setTimeout(() => { rendered = state; ctl?.schedule(); }, 0);
    else ctl?.schedule();
  };
  const commit = (body) => {
    const g = JSON.stringify(body.graph);
    if (body.expected_draft_hash && body.expected_draft_hash !== server.hash && g !== server.graph) {
      return { err: conflict409() };
    }
    if (g !== server.graph) { server.writes++; server.graph = g; server.hash = hashN(++server.n); }
    return { ok: { flow: { ...FLOW, draft_hash: server.hash } } };
  };
  ctl = createAutosaveController({
    getState: () => (renderLag ? rendered : state), dispatch,
    save: (_u, s) => {
      const body = buildSavePayload(s); sent.push(body);
      if (mode === 'network-error') return Promise.reject(new TypeError('Failed to fetch'));
      if (mode === 'hold-commit-lost') return new Promise((_resolve, reject) => held.push(() => {
        commit(body); reject(new TypeError('Failed to fetch')); }));
      if (mode === 'hold') return new Promise((resolve, reject) => held.push(() => {
        const r = commit(body); return r.err ? reject(r.err) : resolve(r.ok); }));
      const r = commit(body);
      if (mode === 'commit-then-network-error') return Promise.reject(new TypeError('Failed to fetch'));
      return r.err ? Promise.reject(r.err) : Promise.resolve(r.ok);
    },
    ...(recover ? {
      graphOf: (s) => buildSavePayload(s).graph,
      fetchDraft: async () => {
        server.gets++;
        const flow = { ...FLOW, graph: reverseKeys(JSON.parse(server.graph)), draft_hash: server.hash };
        server.afterGet?.();
        return { flow };
      },
    } : {}),
    setTimer: (fn, delay) => { const t = { fn, delay }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    log: null,
  });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  let k = 0;
  const edit = () => dispatch({ type: 'UPDATE_NODE', id: 'n1', patch: { text: `Hi ${++k}` } });
  const fireOne = async () => { const t = timers.shift(); if (t) { t.fn(); await tick(); await tick(); } return t; };
  const release = async () => { held.shift()(); await tick(); await tick(); };
  const restore = (graph = V1_GRAPH) => dispatch({ type: 'RESTORE_VERSION', graph });
  return { get state() { return state; }, server, sent, timers, held, dispatch, edit, fireOne, release, tick, restore,
           setMode: (m) => { mode = m; }, saveNow: () => ctl.run({ manual: true }), ctl };
}

describe('KF-29 lost / late save replies', () => {
  it('a retry after a lost reply that the server accepts (200) clears "unsaved" and adopts the new fingerprint', async () => {
    const h = harness();
    h.setMode('commit-then-network-error');
    h.edit(); await h.fireOne();                       // committed on the server, reply lost
    expect(h.server.writes).toBe(1);
    expect(h.state.dirty).toBe(true);
    h.setMode('ok');
    await h.fireOne();                                 // automatic retry, same (old) fingerprint
    expect(h.sent.map((b) => b.expected_draft_hash)).toEqual([H0, H0]);
    expect(h.state.saveConflict).toBe(null);
    expect(h.state.dirty).toBe(false);
    expect(h.state.flowMeta.draft_hash).toBe(hashN(1));
  });

  it('restore while a save is in flight: the late reply still records its fingerprint, so the next save is not a false conflict', async () => {
    const h = harness();
    h.setMode('hold');
    h.edit(); await h.fireOne();                       // autosave in flight
    h.restore();
    await h.release();                                 // in-flight save commits (hash 1)
    expect(h.server.writes).toBe(1);
    expect(h.state.flowMeta.draft_hash).toBe(hashN(1));
    expect(h.state.dirty).toBe(true);                  // the restored graph is NOT marked saved
    expect(h.state.saving).toBe(false);
    h.setMode('ok');
    h.edit(); await h.fireOne();
    expect(h.sent[1].expected_draft_hash).toBe(hashN(1));
    expect(h.state.saveConflict).toBe(null);
    expect(h.state.dirty).toBe(false);
  });

  it('ARCH F2: reload while a save is in flight: the late reply does NOT move the loaded fingerprint (worst case a safe conflict)', async () => {
    const h = harness();
    h.setMode('hold');
    h.edit(); await h.fireOne();
    h.dispatch({ type: 'SEED', flow: FLOW });          // reload answered before the save committed
    await h.release();
    expect(h.server.writes).toBe(1);
    expect(h.state.flowMeta.draft_hash).toBe(H0);      // the loaded draft's fingerprint is kept
    expect(h.state.saveError).toBe(null);
    expect(h.state.saving).toBe(false);
    expect(h.state.dirty).toBe(false);
    h.setMode('ok');
    h.edit(); await h.fireOne();
    expect(h.sent[1].expected_draft_hash).toBe(H0);
    expect(h.state.saveConflict).not.toBe(null);       // refused, never silently overwritten
    expect(h.server.writes).toBe(1);
  });

  it('ARCH F2: restore then reload while a save is in flight: the reload still wins', async () => {
    const h = harness();
    h.setMode('hold');
    h.edit(); await h.fireOne();
    h.restore();
    h.dispatch({ type: 'SEED', flow: FLOW });
    await h.release();
    expect(h.state.flowMeta.draft_hash).toBe(H0);
  });

  it('restore while a save is in flight: the restored graph is then autosaved by itself', async () => {
    const h = harness();
    h.setMode('hold');
    h.edit(); await h.fireOne();
    h.restore();
    h.setMode('ok');
    await h.release();                                 // late reply re-arms autosave
    expect(h.timers).toHaveLength(1);
    await h.fireOne();
    expect(h.sent[1].graph.nodes.n1.text).toBe('Old v1');
    expect(h.sent[1].expected_draft_hash).toBe(hashN(1));
    expect(h.state.dirty).toBe(false);
  });

  it('a late reply for another flow is still ignored', async () => {
    const h = harness();
    h.setMode('hold');
    h.edit(); await h.fireOne();
    h.dispatch({ type: 'SEED', flow: { ...FLOW, flow_uuid: 'f-other', draft_hash: 'f'.repeat(32) } });
    await h.release();
    expect(h.state.flowMeta.draft_hash).toBe('f'.repeat(32));
  });
});

describe('QA F1 lost reply, then more edits before the retry', () => {
  it('P1b: the stored draft is this tab\'s own lost save: one GET, fingerprint adopted, current edits saved, no banner', async () => {
    const h = harness({ recover: true });
    h.setMode('commit-then-network-error');
    h.edit(); await h.fireOne();                       // stored on the server, reply lost
    expect(h.server.writes).toBe(1);
    h.setMode('ok');
    h.edit();                                          // admin keeps typing before the retry
    await h.fireOne();
    expect(h.state.saveConflict).toBe(null);
    expect(h.server.gets).toBe(1);
    expect(h.sent.map((b) => b.expected_draft_hash)).toEqual([H0, H0, hashN(1)]);
    expect(h.server.writes).toBe(2);
    expect(JSON.parse(h.server.graph).nodes.n1.text).toBe('Hi 2');   // the latest edits are stored
    expect(h.state.dirty).toBe(false);
    expect(h.state.saveError).toBe(null);
    expect(h.state.flowMeta.draft_hash).toBe(hashN(2));
  });

  it('P1b with React\'s render delay: the resend carries the adopted fingerprint, not the stale one', async () => {
    const h = harness({ recover: true, renderLag: true });
    h.setMode('commit-then-network-error');
    h.edit(); await h.tick(); await h.fireOne(); await h.tick();
    h.setMode('ok');
    h.edit(); await h.tick();
    await h.fireOne(); await h.tick(); await h.tick();
    expect(h.server.gets).toBe(1);
    expect(h.sent.map((b) => b.expected_draft_hash)).toEqual([H0, H0, hashN(1)]);
    expect(h.state.saveConflict).toBe(null);
    expect(h.state.dirty).toBe(false);
  });

  it('P1b via Save click: same recovery for a manual save', async () => {
    const h = harness({ recover: true });
    h.setMode('commit-then-network-error');
    h.edit(); await h.fireOne();
    h.setMode('ok');
    h.edit();
    await h.saveNow();
    expect(h.state.saveConflict).toBe(null);
    expect(h.state.dirty).toBe(false);
    expect(h.server.gets).toBe(1);
  });

  it('a real change elsewhere after a lost reply is still a conflict (one GET, banner, nothing overwritten)', async () => {
    const h = harness({ recover: true });
    h.setMode('network-error');                        // never reached the server
    h.edit(); await h.fireOne();
    h.server.hash = '9'.repeat(32); h.server.graph = JSON.stringify({ entry_node_id: 'x', nodes: {} });
    h.setMode('ok');
    h.edit(); await h.fireOne();
    expect(h.server.gets).toBe(1);
    expect(h.state.saveConflict).not.toBe(null);
    expect(h.state.flowMeta.draft_hash).toBe(H0);
    expect(h.sent).toHaveLength(2);
    expect(h.server.writes).toBe(0);
  });

  it('if the resend is refused too (changed elsewhere meanwhile) the banner shows: no second GET, no loop', async () => {
    const h = harness({ recover: true });
    h.setMode('commit-then-network-error');
    h.edit(); await h.fireOne();
    h.setMode('ok');
    h.server.afterGet = () => { h.server.hash = '9'.repeat(32); h.server.graph = '"changed elsewhere"'; h.server.afterGet = null; };
    h.edit(); await h.fireOne(); await h.tick(); await h.tick();
    expect(h.server.gets).toBe(1);
    expect(h.sent).toHaveLength(3);
    expect(h.state.saveConflict).not.toBe(null);
    expect(h.timers).toHaveLength(0);
  });

  it('QA-3 strict rule: reload between a lost save and the 409 -> no GET, no adoption, the conflict banner shows', async () => {
    const h = harness({ recover: true });
    h.setMode('hold-commit-lost');
    h.edit(); await h.fireOne();                       // save in flight
    h.dispatch({ type: 'SEED', flow: FLOW });          // reload answered before the save committed (still H0)
    await h.release();                                 // now stored on the server, reply lost
    expect(h.server.writes).toBe(1);
    expect(h.state.flowMeta.draft_hash).toBe(H0);
    h.setMode('ok');
    h.edit(); await h.fireOne(); await h.tick(); await h.tick();
    expect(h.sent.map((b) => b.expected_draft_hash)).toEqual([H0, H0]);
    expect(h.server.gets).toBe(0);                     // the pre-reload save is not a candidate
    expect(h.state.saveConflict).not.toBe(null);       // safe: the admin reloads
    expect(h.state.flowMeta.draft_hash).toBe(H0);      // nothing adopted
    expect(h.server.writes).toBe(1);                   // nothing overwritten
  });

  it('QA-3 strict rule: a version restore (no reload) between a lost save and the 409 still recovers', async () => {
    const h = harness({ recover: true });
    h.setMode('commit-then-network-error');
    h.edit(); await h.fireOne();                       // stored on the server, reply lost
    h.restore();                                       // same load: loadEpoch unchanged
    h.setMode('ok');
    await h.fireOne(); await h.tick(); await h.tick();
    expect(h.server.gets).toBe(1);
    expect(h.sent.map((b) => b.expected_draft_hash)).toEqual([H0, H0, hashN(1)]);
    expect(h.state.saveConflict).toBe(null);
    expect(JSON.parse(h.server.graph).nodes.n1.text).toBe('Old v1');
    expect(h.state.dirty).toBe(false);
  });

  it('a conflict with no earlier failed save does not GET at all', async () => {
    const h = harness({ recover: true });
    h.server.hash = '9'.repeat(32); h.server.graph = '"changed elsewhere"';
    h.edit(); await h.fireOne();
    expect(h.server.gets).toBe(0);
    expect(h.state.saveConflict).not.toBe(null);
  });

  it('canonicalJson ignores key order (as jsonb stores it) but not values', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: 'z' } }))
      .toBe(canonicalJson({ a: { c: 'z', d: [1, { x: 1, y: 2 }] }, b: 1 }));
    expect(canonicalJson({ a: 1, u: undefined })).toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
  });
});

describe('ARCH F1 / QA F2 Publish waits until the draft is saved', () => {
  it('blocked while saving, with unsaved edits or unsaved node moves; allowed when saved', () => {
    expect(publishBlockedReason({ saving: true })).toMatch(/Saving your changes/);
    expect(publishBlockedReason({ dirty: true })).toBe('Save your changes before publishing.');
    expect(publishBlockedReason({ layoutDirty: true })).toBe('Save your changes before publishing.');
    expect(publishBlockedReason({ dirty: false, layoutDirty: false, saving: false })).toBe(null);
  });

  it('a failed pre-publish save leaves Publish blocked; a later successful save unblocks it', async () => {
    const h = harness();
    h.edit();
    h.setMode('network-error');
    await h.saveNow().catch(() => {});                 // the save Publish runs first
    expect(h.state.saveError).not.toBe(null);
    expect(publishBlockedReason(h.state)).toBe('Save your changes before publishing.');
    h.setMode('ok');
    await h.saveNow();
    expect(publishBlockedReason(h.state)).toBe(null);
  });

  it('blocked while the pre-publish save is still running', async () => {
    const h = harness();
    h.setMode('hold');
    h.edit();
    const p = h.saveNow();
    await h.tick();
    expect(h.state.saving).toBe(true);
    expect(publishBlockedReason(h.state)).not.toBe(null);
    await h.release(); await p;
    expect(publishBlockedReason(h.state)).toBe(null);
  });
});

describe('KF-30 Restore version makes the restored graph the draft', () => {
  it('restore marks the draft changed with a new revision (so autosave / Publish save it)', () => {
    const h = harness();
    const rev = h.state.rev;
    h.restore();
    expect(h.state.nodes.n1.text).toBe('Old v1');
    expect(h.state.dirty).toBe(true);
    expect(h.state.rev).toBe(rev + 1);
    expect(h.timers).toHaveLength(1);                  // autosave armed
  });

  it('autosave saves the restored graph (with its positions) against the unchanged fingerprint', async () => {
    const h = harness();
    h.restore();
    expect(h.state.flowMeta.draft_hash).toBe(H0);
    await h.fireOne();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].graph.nodes.n1.text).toBe('Old v1');
    expect(h.sent[0].graph._layout.n1).toEqual({ x: 10, y: 10 });
    expect(h.sent[0].expected_draft_hash).toBe(H0);
    expect(h.state.dirty).toBe(false);
    expect(h.state.layoutDirty).toBe(false);
  });

  it('restore during a draft conflict keeps the conflict and the stale fingerprint, and saves nothing', async () => {
    const h = harness();
    h.server.hash = '9'.repeat(32); h.server.graph = 'changed elsewhere';
    h.edit(); await h.fireOne();                       // 409
    expect(h.state.saveConflict).not.toBe(null);
    h.restore();
    expect(h.state.flowMeta.draft_hash).toBe(H0);
    expect(h.state.saveConflict).not.toBe(null);
    expect(h.timers).toHaveLength(0);
    await h.saveNow();
    expect(h.sent).toHaveLength(1);
  });
});

describe('KF-31 / KF-32 F10 publish conflict', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('publish sends the tab\'s draft fingerprint (and none when there is none)', async () => {
    const mem = new Map();
    vi.stubGlobal('localStorage', { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) });
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ version: { version_number: 2 } }) }));
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const { api } = await import('../api/client.js');
    await api.ivr.publish('f-safe', 'notes', H0);
    await api.ivr.publish('f-safe', '', undefined);
    const bodies = fetchMock.mock.calls.map(([, o]) => JSON.parse(o.body));
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/ivr\/flows\/f-safe\/publish$/);
    expect(bodies[0]).toEqual({ change_notes: 'notes', expected_draft_hash: H0 });
    expect(bodies[1]).toEqual({});
  });

  it('a 409 DRAFT_CONFLICT from publish sets the same conflict banner as a save conflict', () => {
    const h = harness();
    const { conflict } = describePublishFailure(conflict409(), 'publish');
    h.dispatch({ type: 'SET_DRAFT_CONFLICT', conflict });
    expect(h.state.saveConflict).toEqual({ updatedAt: '2026-11-30T07:06:26.377Z', updatedBy: 'other@test.local' });
  });

  it('publish / pre-publish save conflicts are described in plain words, never the raw code', () => {
    for (const stage of ['publish', 'save']) {
      const { conflict, message } = describePublishFailure(conflict409(), stage);
      expect(conflict).not.toBe(null);
      expect(message).toBe(PUBLISH_CONFLICT_MESSAGE);
      expect(message).not.toMatch(/DRAFT_CONFLICT/);
    }
    expect(describePublishFailure(Object.assign(new Error('HTTP 500'), { status: 500, data: {} }), 'save').message)
      .toBe('Could not save before publishing: HTTP 500');
    expect(describePublishFailure(Object.assign(new Error('INVALID'), { status: 400, data: { errors: ['a', 'b'] } }), 'publish').message)
      .toBe('a · b');
  });

  // Built exactly as api/client.js does: err.message = the reply's `error` code.
  const apiError = (status, data) => Object.assign(new Error(data.error || `HTTP ${status}`), { data, status });

  it('QA-3 F1: a publish failure shows the server\'s sentence, never the raw code', () => {
    const cases = [
      [503, { error: 'DB_RETRY', message: 'The server was busy. Please try again.' }],
      [503, { error: 'MEDIA_BUSY', message: 'A referenced media file is being changed right now. Nothing was saved — try again shortly.' }],
      [503, { error: 'MEDIA_CHANGED', message: 'The item changed while it was being saved. Nothing was saved — try again.' }],
    ];
    for (const [status, data] of cases) {
      const { conflict, message } = describePublishFailure(apiError(status, data), 'publish');
      expect(conflict).toBe(null);
      expect(message).toBe(data.message);
    }
  });

  it('QA-3 F1: a publish failure without a message still reads as plain words', () => {
    const msg = (status, data) => describePublishFailure(apiError(status, data), 'publish').message;
    for (const code of ['DB_RETRY', 'MEDIA_BUSY', 'MEDIA_CHANGED', 'SOME_NEW_CODE']) {
      const m = msg(503, { error: code });
      expect(m).not.toMatch(/[A-Z]+_[A-Z]+/);
      expect(m.length).toBeGreaterThan(10);
    }
    expect(msg(503, { error: 'SOME_NEW_CODE' })).toBe(PUBLISH_FAILED_MESSAGE);
    expect(msg(502, {})).toBe(PUBLISH_FAILED_MESSAGE);                 // "HTTP 502" is not shown
    expect(msg(404, { error: 'Flow not found' })).toBe('Flow not found'); // already words: kept
    expect(describePublishFailure(new TypeError('Failed to fetch'), 'publish').message).toBe('Failed to fetch');
    expect(describePublishFailure(undefined, 'publish').message).toBe(PUBLISH_FAILED_MESSAGE);
  });
});

describe('KF-32 F6 / F7', () => {
  it('F6: a failed manual Save of moved nodes says "click Save to retry", and no retry is armed', async () => {
    const h = harness();
    h.dispatch({ type: 'MOVE_NODE', id: 'n2', x: 450, y: 160 });
    h.setMode('network-error');
    await h.saveNow().catch(() => {});
    expect(h.sent).toHaveLength(1);
    expect(h.timers).toHaveLength(0);
    expect(h.state.saveError).not.toMatch(/retrying in/);
    expect(h.state.saveError).toMatch(/Click Save to retry/);
  });

  it('F6: a failed autosave of a real edit still says "retrying" and does retry', async () => {
    const h = harness();
    h.setMode('network-error');
    h.edit(); await h.fireOne();
    expect(h.state.saveError).toMatch(/retrying in/);
    expect(h.timers).toHaveLength(1);
  });

  it('F7: during a draft conflict, Save / Ctrl+S (manual run) sends nothing', async () => {
    const h = harness();
    h.server.hash = '9'.repeat(32); h.server.graph = 'changed elsewhere';
    h.edit(); await h.fireOne();                       // 409 -> conflict
    expect(h.state.saveConflict).not.toBe(null);
    await h.saveNow();
    h.dispatch({ type: 'MOVE_NODE', id: 'n2', x: 1, y: 1 });
    await h.saveNow();
    expect(h.sent).toHaveLength(1);
  });

  it('F7: during a draft conflict, further edits do not autosave; a reload starts saving again', async () => {
    const h = harness();
    h.server.hash = '9'.repeat(32); h.server.graph = 'changed elsewhere';
    h.edit(); await h.fireOne();
    h.edit();
    expect(h.timers).toHaveLength(0);
    expect(h.sent).toHaveLength(1);
    h.dispatch({ type: 'SEED', flow: { ...FLOW, draft_hash: '9'.repeat(32) } });   // Reload latest draft
    h.edit(); await h.fireOne();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].expected_draft_hash).toBe('9'.repeat(32));
  });
});
