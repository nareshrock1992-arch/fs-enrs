import { useReducer, useCallback, useEffect, useRef } from 'react';
import { api } from '../api/client.js';
import { createAutosaveController, INITIAL_SAVE_STATUS } from './autosave.js';
import { defaultNodeName, copyNodeName } from '../components/ivr/canvas/nodeIdentity.js';
import { sameViewport } from '../components/ivr/canvas/viewportSync.js';

// ── ID generation ─────────────────────────────────────────────────────────────

let _seq = 0;
function genId() {
  return `node_${Date.now()}_${++_seq}`;
}

// ── Default fields per node type ──────────────────────────────────────────────

export const NODE_DEFAULTS = {
  play:              { audio_url: '/media/', next: '' },
  say:               { text: '', language: 'en-US', next: '' },
  gather:            { config_version: 2, retry_mode: 'internal', max_attempts: 3, reprompt_pause_ms: 700, allow_barge_in: 'yes', min_digits: 1, max_digits: 1, timeout_seconds: 5, inter_digit_timeout: 2, terminators: '', variable_name: 'gather_result', prompt_source_type: 'tts', prompt_text: '', branches: {} },
  queue_wait:        { queue: '', max_wait_seconds: 120, recheck_interval_seconds: 5, check_timeout_seconds: 5, hold_source_type: 'none', announcement_source_type: 'none', announcement_every_seconds: 0, policy_no_available_agents: 'wait', policy_all_agents_paused: 'wait', policy_no_agents_logged_in: 'wait', policy_no_members: 'error', policy_queue_not_found: 'error', max_waiting: 0, policy_queue_full: 'overflow', branches: {} },
  goto:              { target_node_id: '' },
  ens:               { ens_config_var: 'ens_configuration_id', recording_file_var: 'recorded_file_path', next: '' },
  ers:               { ers_configuration_id: '' },
  hangup:            { goodbye_source_type: 'none' },
  condition:         { variable: 'gather_result', operator: '==', expected_value: '', true_node: '', false_node: '' },
  record_message:    { variable_name: 'recorded_file_path', prompt_source_type: 'tts', prompt_text: 'Please record your message after the tone. Press pound when done.', max_seconds: 60, silence_threshold: 500, silence_hits: 3, next: '' },
  set_variable:      { variable: '', value: '', next: '' },
  transfer:          { destination: '', dialplan: 'XML', context: 'default' },
  webhook:           { url: '', body_template: '', next: '' },
  ers_ring_all:      { tier: 'primary' },
  ers_overflow_check: { branches: { primary: '', secondary: '', full: '' } },
  ers_overflow_wait: { hold_source_type: 'tts', hold_prompt_text: 'All emergency responders are currently engaged. Please remain on the line.', max_wait_seconds: 300, next: '' },
  ens_blast_record:  { pin_prompt_source_type: 'tts', pin_prompt_text: 'Please enter your authorization PIN followed by pound.', pin_prompt_audio_url: '', record_prompt_source_type: 'tts', record_prompt_text: 'Record your emergency message after the tone. Press pound when finished.', record_prompt_audio_url: '', max_record_seconds: 120, next: '' },
  ens_playback: { branches: { active: '', unauthorized: '', no_campaign: '', expired: '' } },
  // Check opening hours (M4c): all four exits exist from the start, unconnected.
  business_hours: { branches: { open: '', closed: '', holiday: '', cant_check: '' } },
};

// ── Derive edges from node fields ─────────────────────────────────────────────

export function deriveEdges(nodes) {
  const edges = [];
  for (const [id, node] of Object.entries(nodes)) {
    if (node.next) {
      edges.push({ id: `${id}__next`, from: id, fromPort: 'next', to: node.next });
    }
    if (node.target_node_id) {
      edges.push({ id: `${id}__goto`, from: id, fromPort: 'goto', to: node.target_node_id });
    }
    if (node.true_node) {
      edges.push({ id: `${id}__true`, from: id, fromPort: 'true', to: node.true_node });
    }
    if (node.false_node) {
      edges.push({ id: `${id}__false`, from: id, fromPort: 'false', to: node.false_node });
    }
    if (node.branches) {
      for (const [key, target] of Object.entries(node.branches)) {
        if (target) {
          edges.push({ id: `${id}__${key}`, from: id, fromPort: key, to: target });
        }
      }
    }
  }
  return edges;
}

// ── Serialise graph for API (strip layout positions) ─────────────────────────

export function serialiseGraph(nodes, entryNodeId) {
  const apiNodes = {};
  for (const [id, node] of Object.entries(nodes)) {
    // eslint-disable-next-line no-unused-vars
    const { x, y, id: _id, ...rest } = node;
    // Gather: never persist/validate an empty branch target. Incomplete UI state
    // (a just-added option row, a disconnected port, or a branch whose target
    // node was deleted → left as "") stays UI-only and is stripped here — the one
    // choke point shared by both save (persistGraph) and Validate. This prevents
    // the Zod "String must contain at least 1 character(s)" / "Node ID must be
    // alphanumeric/underscore/hyphen" errors that empty branch targets caused.
    if (rest.type === 'gather' && rest.branches && typeof rest.branches === 'object') {
      const cleaned = {};
      for (const [k, v] of Object.entries(rest.branches)) {
        if (typeof v === 'string' && v.trim() !== '') cleaned[k] = v;
      }
      rest.branches = cleaned;
    }
    apiNodes[id] = rest;
  }
  return { entry_node_id: entryNodeId, nodes: apiNodes };
}

// ── Deserialise API graph → canvas nodes (add positions) ─────────────────────

export function deserialiseGraph(apiGraph) {
  if (!apiGraph?.nodes) return { nodes: {}, entryNodeId: '', viewport: null };

  const layout   = apiGraph._layout   || {};
  const viewport = apiGraph._viewport || null;
  const nodes    = {};
  let col = 0;

  for (const [id, node] of Object.entries(apiGraph.nodes)) {
    const pos = layout[id] || { x: 80 + (col % 4) * 200, y: 80 + Math.floor(col / 4) * 160 };
    nodes[id] = { id, ...node, x: pos.x, y: pos.y };
    col++;
  }

  return { nodes, entryNodeId: apiGraph.entry_node_id || '', viewport };
}

// ── Save payload ──────────────────────────────────────────────────────────────
// The whole draft (graph + canvas layout + viewport), plus the fingerprint of the
// draft this tab last loaded/saved so the server refuses (409 DRAFT_CONFLICT)
// instead of overwriting a newer draft saved elsewhere.
export function buildSavePayload(s) {
  const graph = serialiseGraph(s.nodes, s.entryNodeId);
  const layout = {};
  for (const [id, node] of Object.entries(s.nodes)) layout[id] = { x: node.x, y: node.y };
  graph._layout = layout;
  if (s.viewport) graph._viewport = s.viewport;
  const expected = s.flowMeta?.draft_hash;
  return expected ? { graph, expected_draft_hash: expected } : { graph };
}

// ── Reducer ───────────────────────────────────────────────────────────────────

const INIT = {
  nodes:        {},
  entryNodeId:  '',
  selected:     null,
  dirty:        false,
  saving:       false,
  saveError:    null,
  rev:          0,      // bumped on every graph edit (see reducer wrapper)
  seedEpoch:    0,      // bumped on every SEED / RESTORE_VERSION — a save in flight then never marks the new canvas saved
  loadEpoch:    0,      // bumped on every SEED only — a late save reply never moves the fingerprint of a freshly loaded draft
  saveStatus:   INITIAL_SAVE_STATUS,
  saveConflict: null,   // { updatedAt, updatedBy } when the server refused a save: draft changed elsewhere
  errors:       {},
  nodeWarnings: {},
  warnings:     [],
  flowMeta:     null,
  viewport:     null, // null = new flow (default transform); object = restore saved pan+zoom
  // Moving nodes is layout, not a call-flow edit: it does NOT autosave. The new
  // positions are saved with the next real edit or when the admin clicks Save.
  layoutDirty:  false,
  layoutRev:    0,      // bumped on every node move; a save clears layoutDirty only if no move happened during it
};

// Wrapper: any edit that changes the graph and leaves it dirty gets
// a new revision, so a save that was in flight during the edit cannot mark the
// newer state as saved.
export function reducer(state, action) {
  const next = baseReducer(state, action);
  // MOVE_NODE is layout (tracked by layoutRev), so it never forces a new save revision.
  // RESTORE_VERSION sets its own revision.
  if (next !== state && next.dirty && action.type !== 'SEED' && action.type !== 'MOVE_NODE' &&
      action.type !== 'RESTORE_VERSION' &&
      (next.nodes !== state.nodes || next.entryNodeId !== state.entryNodeId)) {
    return { ...next, rev: state.rev + 1 };
  }
  return next;
}

function baseReducer(state, action) {
  switch (action.type) {

    case 'SEED': {
      const { nodes, entryNodeId, viewport } = deserialiseGraph(action.flow.graph);
      return { ...INIT, nodes, entryNodeId, viewport, flowMeta: action.flow,
               seedEpoch: (state.seedEpoch || 0) + 1, loadEpoch: (state.loadEpoch || 0) + 1 };
    }

    // KF-30: "Restore version" puts an old published graph on the canvas AS THE
    // DRAFT. Unlike SEED (a load, which is clean) it is a change that must be
    // saved: dirty with a new revision, so autosave saves it and Publish saves it
    // first. The stored draft is unchanged until that save, so the fingerprint
    // (flowMeta.draft_hash) stays; an existing draft conflict stays too (reload
    // is the only way out). seedEpoch moves so a save that was in flight for the
    // previous canvas can never mark the restored graph as saved.
    case 'RESTORE_VERSION': {
      const { nodes, entryNodeId, viewport } = deserialiseGraph(action.graph);
      return {
        ...state,
        nodes, entryNodeId,
        viewport:     viewport || state.viewport,
        selected:     null,
        dirty:        true,
        rev:          (state.rev || 0) + 1,
        layoutDirty:  false,                  // the restored positions ride along with the save
        layoutRev:    (state.layoutRev || 0) + 1,
        seedEpoch:    (state.seedEpoch || 0) + 1,
        errors: {}, nodeWarnings: {}, warnings: [],
      };
    }

    // A save reply that arrived after a reload / restore of the same flow (KF-29):
    // the request is over. The controller passes the returned fingerprint only
    // after a restore (not after a reload, ARCH F2). Nothing is marked saved; a
    // conflict is not cleared.
    case 'STALE_SAVE_REPLY':
      return {
        ...state,
        saving: false,
        flowMeta: action.draftHash && state.flowMeta
          ? { ...state.flowMeta, draft_hash: action.draftHash } : state.flowMeta,
      };

    // QA F1: the stored draft is exactly this tab's earlier save whose reply was
    // lost — take its fingerprint so the current edits can be sent on top of it.
    // Nothing is marked saved here.
    case 'ADOPT_DRAFT_HASH':
      return state.flowMeta && action.draftHash
        ? { ...state, flowMeta: { ...state.flowMeta, draft_hash: action.draftHash } } : state;

    // Publish refused with 409 DRAFT_CONFLICT (KF-31): same banner as a save conflict.
    case 'SET_DRAFT_CONFLICT':
      return { ...state, saveConflict: action.conflict || { updatedAt: null, updatedBy: null } };

    // KF-26: pan/zoom is viewing, not editing. It never marks the draft changed
    // (so it never triggers an autosave on its own); the latest viewport is kept
    // in memory and rides along with the next real edit's save. An identical
    // viewport is a no-op.
    case 'MOVE_VIEWPORT':
      if (sameViewport(state.viewport, action.viewport)) return state;
      return { ...state, viewport: action.viewport };

    case 'RESTORE_SNAPSHOT':
      return {
        ...state,
        nodes:       action.nodes,
        entryNodeId: action.entryNodeId,
        selected:    action.selected ?? state.selected,
        dirty:       true,
      };

    case 'ADD_NODE': {
      const id = genId();
      // A readable default name ("Menu 1") instead of an anonymous node; the
      // administrator can rename it. Cosmetic: the runtime never reads it.
      const nickname = defaultNodeName(action.nodeType, state.nodes);
      return {
        ...state,
        nodes: {
          ...state.nodes,
          [id]: {
            id, type: action.nodeType, x: action.x, y: action.y, ...NODE_DEFAULTS[action.nodeType],
            ...(nickname ? { nickname } : {}),
          },
        },
        entryNodeId: state.entryNodeId || id,
        selected:    id,
        dirty:       true,
      };
    }

    case 'DUPLICATE_NODE': {
      const id = genId();
      // eslint-disable-next-line no-unused-vars
      const { id: _srcId, x: _sx, y: _sy, ...fields } = action.sourceNode;
      // Never two nodes with the same name: "Menu 2" or "Main menu (copy)".
      const nickname = copyNodeName(action.sourceNode, state.nodes);
      return {
        ...state,
        nodes: {
          ...state.nodes,
          [id]: { id, ...fields, ...(nickname ? { nickname } : {}), x: action.x, y: action.y },
        },
        selected: id,
        dirty:    true,
      };
    }

    case 'UPDATE_NODE': {
      const node = state.nodes[action.id];
      if (!node) return state;
      return {
        ...state,
        nodes: { ...state.nodes, [action.id]: { ...node, ...action.patch } },
        dirty: true,
      };
    }

    case 'MOVE_NODE': {
      const node = state.nodes[action.id];
      if (!node) return state;
      if (node.x === action.x && node.y === action.y) return state; // click without moving is not an edit
      // Layout only: marks "layout not saved" instead of dirty, so it never
      // triggers an autosave by itself (owner decision 2026-11-30).
      return {
        ...state,
        nodes: { ...state.nodes, [action.id]: { ...node, x: action.x, y: action.y } },
        layoutDirty: true,
        layoutRev: (state.layoutRev || 0) + 1,
      };
    }

    case 'MOVE_NODES': {
      // Tidy up: many positions at once. Layout only, like MOVE_NODE.
      let changed = false;
      const next = { ...state.nodes };
      for (const [id, p] of Object.entries(action.positions || {})) {
        const node = next[id];
        if (!node || (node.x === p.x && node.y === p.y)) continue;
        next[id] = { ...node, x: p.x, y: p.y };
        changed = true;
      }
      if (!changed) return state;
      return { ...state, nodes: next, layoutDirty: true, layoutRev: (state.layoutRev || 0) + 1 };
    }

    case 'DELETE_NODE': {
      const { [action.id]: _removed, ...remaining } = state.nodes;
      const cleaned = {};
      for (const [nid, node] of Object.entries(remaining)) {
        const patched = { ...node };
        if (patched.next === action.id)           patched.next = '';
        if (patched.target_node_id === action.id) patched.target_node_id = '';
        if (patched.true_node  === action.id)     patched.true_node  = '';
        if (patched.false_node === action.id)     patched.false_node = '';
        if (patched.branches) {
          patched.branches = { ...patched.branches };
          for (const [k, v] of Object.entries(patched.branches)) {
            if (v === action.id) patched.branches[k] = '';
          }
        }
        cleaned[nid] = patched;
      }
      return {
        ...state,
        nodes:       cleaned,
        entryNodeId: state.entryNodeId === action.id ? '' : state.entryNodeId,
        selected:    state.selected    === action.id ? null : state.selected,
        dirty:       true,
      };
    }

    case 'CONNECT': {
      const node = state.nodes[action.from];
      if (!node) return state;
      let patched = { ...node };
      if      (action.fromPort === 'next')  patched.next = action.to;
      else if (action.fromPort === 'goto')  patched.target_node_id = action.to;
      else if (action.fromPort === 'true')  patched.true_node = action.to;
      else if (action.fromPort === 'false') patched.false_node = action.to;
      else patched.branches = { ...patched.branches, [action.fromPort]: action.to };
      return { ...state, nodes: { ...state.nodes, [action.from]: patched }, dirty: true };
    }

    case 'DISCONNECT': {
      const node = state.nodes[action.from];
      if (!node) return state;
      let patched = { ...node };
      if      (action.fromPort === 'next')  patched.next = '';
      else if (action.fromPort === 'goto')  patched.target_node_id = '';
      else if (action.fromPort === 'true')  patched.true_node = '';
      else if (action.fromPort === 'false') patched.false_node = '';
      else patched.branches = { ...patched.branches, [action.fromPort]: '' };
      return { ...state, nodes: { ...state.nodes, [action.from]: patched }, dirty: true };
    }

    case 'SET_SELECTED':  return { ...state, selected: action.id };
    case 'SET_ENTRY':     return { ...state, entryNodeId: action.id, dirty: true };

    case 'SET_ERRORS': {
      const nodeWarnings = {};
      for (const w of (action.warnings || [])) {
        const m = w.match(/^Node "([^"]+)"/);
        const nid = m?.[1];
        if (nid) nodeWarnings[nid] = [...(nodeWarnings[nid] || []), w];
      }
      return { ...state, errors: action.errors || {}, warnings: action.warnings || [], nodeWarnings };
    }

    case 'MARK_SAVING':      return { ...state, saving: true,  saveError: null };
    // Only clean if nothing was edited while the save was in flight (action.rev = saved revision).
    // Draft conflict check: the draft fingerprint (flowMeta.draft_hash) moves only on
    // this tab's own successful graph save (or a fresh load / SEED, or ADOPT_DRAFT_HASH
    // when the stored draft is this tab's own lost-reply save) — never from a
    // rename / test-flag response, which could hide another window's change.
    case 'MARK_SAVED':       return { ...state, saving: false, dirty: action.rev === undefined ? false : state.rev !== action.rev,
                                      saveError: null, saveStatus: INITIAL_SAVE_STATUS, saveConflict: null,
                                      // the save carried the node positions it saw; later moves stay "not saved"
                                      layoutDirty: !!state.layoutDirty && action.layoutRev !== undefined && state.layoutRev !== action.layoutRev,
                                      flowMeta: action.draftHash && state.flowMeta
                                        ? { ...state.flowMeta, draft_hash: action.draftHash } : state.flowMeta };
    case 'MARK_SAVE_ERROR':  return { ...state, saving: false, saveError: action.message || 'Autosave failed',
                                      saveStatus: action.status || state.saveStatus,
                                      // a conflict stays until a reload (SEED) or a successful save
                                      saveConflict: action.conflict || state.saveConflict || null };
    case 'UPDATE_META': {
      // eslint-disable-next-line no-unused-vars
      const { draft_hash, graph, ...patch } = action.patch || {};
      return { ...state, flowMeta: { ...state.flowMeta, ...patch } };
    }

    default: return state;
  }
}

// ── useIvrGraph hook ──────────────────────────────────────────────────────────

const MAX_UNDO_STEPS = 100;

export function useIvrGraph(flowUuid) {
  const [state, dispatch] = useReducer(reducer, INIT);
  const stateRef   = useRef(state);
  stateRef.current = state;

  // ── Undo / redo history (stored in refs — not React state, no re-renders) ──
  const undoStack = useRef([]); // [ { nodes, entryNodeId }, ... ]
  const redoStack = useRef([]); // [ { nodes, entryNodeId }, ... ]

  // Capture snapshot of current nodes/entryNodeId into the undo stack.
  // Must be called BEFORE the mutating dispatch.
  const pushUndoRef = useRef(null);
  pushUndoRef.current = () => {
    undoStack.current.push({
      nodes:       stateRef.current.nodes,
      entryNodeId: stateRef.current.entryNodeId,
      selected:    stateRef.current.selected,
    });
    if (undoStack.current.length > MAX_UNDO_STEPS) undoStack.current.shift();
    redoStack.current = []; // new action wipes redo future
  };

  // Load flow on mount
  useEffect(() => {
    if (!flowUuid) return;
    api.ivr.get(flowUuid).then(({ flow }) => {
      dispatch({ type: 'SEED', flow });
    }).catch(console.error);
  }, [flowUuid]);

  // ── Persist ───────────────────────────────────────────────────────────────

  // Autosave (policy + single in-flight request + stale-response guard live in
  // ./autosave.js). The error message shown in the toolbar prefers the first
  // structural error (e.g. "node X: references non-existent node Y"), then the
  // server's human message, over the raw HTTP error code.
  const autosave = useRef(null);
  if (!autosave.current) {
    autosave.current = createAutosaveController({
      getState: () => stateRef.current,
      dispatch,
      save: (flowUuid, s) => api.ivr.update(flowUuid, buildSavePayload(s)),
      graphOf: (s) => buildSavePayload(s).graph,
      fetchDraft: (flowUuid) => api.ivr.get(flowUuid),
    });
  }

  useEffect(() => {
    autosave.current.activate();
    return () => autosave.current.dispose();
  }, []);

  useEffect(() => {
    autosave.current.schedule();
  }, [state.dirty, state.saving, state.rev, state.saveStatus, state.flowMeta?.flow_uuid]);

  // Explicit user action: saves even when autosave is paused; rejects on failure.
  const saveNow = useCallback(() => autosave.current.run({ manual: true }), []);

  // After a draft conflict: load the latest stored draft (drops this tab's unsaved
  // changes, which the banner says) and start a fresh undo history.
  const reloadDraft = useCallback(() => api.ivr.get(flowUuid).then(({ flow }) => {
    undoStack.current = [];
    redoStack.current = [];
    dispatch({ type: 'SEED', flow });
  }), [flowUuid]);

  // Restore an old version as the draft (KF-30). Undo history starts fresh, as
  // after a reload; the restored graph is then saved by autosave.
  const restoreVersion = useCallback((graph) => {
    undoStack.current = [];
    redoStack.current = [];
    dispatch({ type: 'RESTORE_VERSION', graph });
  }, []);

  // Publish refused because the stored draft changed elsewhere (KF-31).
  const markDraftConflict = useCallback((conflict) => dispatch({ type: 'SET_DRAFT_CONFLICT', conflict }), []);

  // ── Public actions (undoable mutations push snapshot first) ──────────────

  const addNode = useCallback((nodeType, x, y) => {
    pushUndoRef.current();
    dispatch({ type: 'ADD_NODE', nodeType, x, y });
  }, []);

  const duplicateNode = useCallback((sourceNode, x, y) => {
    pushUndoRef.current();
    dispatch({ type: 'DUPLICATE_NODE', sourceNode, x, y });
  }, []);

  const updateNode = useCallback((id, patch) => {
    pushUndoRef.current();
    dispatch({ type: 'UPDATE_NODE', id, patch });
  }, []);

  // moveNode is NOT pushed to undo history per-move (too many steps).
  // Arrow-key nudge calls moveNode too, so we keep it fast and non-undoable
  // for now — position is cheap to fix by re-dragging.
  const moveNode = useCallback((id, x, y) => {
    dispatch({ type: 'MOVE_NODE', id, x, y });
  }, []);

  // Tidy up moves every node at once, so it IS undoable (one step).
  const arrangeNodes = useCallback((positions) => {
    pushUndoRef.current();
    dispatch({ type: 'MOVE_NODES', positions });
  }, []);

  const deleteNode = useCallback((id) => {
    pushUndoRef.current();
    dispatch({ type: 'DELETE_NODE', id });
  }, []);

  const connect = useCallback((from, fromPort, to) => {
    pushUndoRef.current();
    dispatch({ type: 'CONNECT', from, fromPort, to });
  }, []);

  const disconnect = useCallback((from, fromPort) => {
    pushUndoRef.current();
    dispatch({ type: 'DISCONNECT', from, fromPort });
  }, []);

  const setSelected   = useCallback((id) => dispatch({ type: 'SET_SELECTED', id }), []);
  const setEntry      = useCallback((id) => dispatch({ type: 'SET_ENTRY',    id }), []);
  const updateMeta    = useCallback((patch) => dispatch({ type: 'UPDATE_META', patch }), []);
  const moveViewport  = useCallback((viewport) => dispatch({ type: 'MOVE_VIEWPORT', viewport }), []);

  // ── Undo / Redo ──────────────────────────────────────────────────────────

  const undo = useCallback(() => {
    if (undoStack.current.length === 0) return;
    // Save current state to redo stack before restoring
    redoStack.current.push({
      nodes:       stateRef.current.nodes,
      entryNodeId: stateRef.current.entryNodeId,
      selected:    stateRef.current.selected,
    });
    const snapshot = undoStack.current.pop();
    dispatch({ type: 'RESTORE_SNAPSHOT', ...snapshot });
  }, []);

  const redo = useCallback(() => {
    if (redoStack.current.length === 0) return;
    undoStack.current.push({
      nodes:       stateRef.current.nodes,
      entryNodeId: stateRef.current.entryNodeId,
      selected:    stateRef.current.selected,
    });
    const snapshot = redoStack.current.pop();
    dispatch({ type: 'RESTORE_SNAPSHOT', ...snapshot });
  }, []);

  // ── Validate ─────────────────────────────────────────────────────────────

  const validate = useCallback(async () => {
    const s = stateRef.current;
    if (!s.flowMeta?.flow_uuid) return;
    try {
      // Pass the current in-memory graph so the backend validates what the
      // designer is actually showing — not the last saved DB copy. This ensures
      // unsaved edits (including intermediate invalid states) are validated.
      const currentGraph = serialiseGraph(s.nodes, s.entryNodeId);
      const result = await api.ivr.validate(s.flowMeta.flow_uuid, currentGraph);
      const errorMap = {};
      for (const err of result.errors || []) {
        const match = err.match(/^node ([^.\s:]+)/);
        const nodeId = match?.[1];
        if (nodeId && s.nodes[nodeId]) errorMap[nodeId] = [...(errorMap[nodeId] || []), err];
        else errorMap['__global'] = [...(errorMap['__global'] || []), err];
      }
      dispatch({ type: 'SET_ERRORS', errors: errorMap, warnings: result.warnings || [] });
      return result;
    } catch (e) {
      console.error('[ivr] validate failed', e);
    }
  }, []);

  const edges = deriveEdges(state.nodes);

  return {
    ...state,
    edges,
    dispatch,
    addNode, duplicateNode, updateNode, moveNode, arrangeNodes, deleteNode,
    connect, disconnect,
    setSelected, setEntry, updateMeta, moveViewport,
    validate, saveNow, reloadDraft, restoreVersion, markDraftConflict,
    undo, redo,
    canUndo: undoStack.current.length > 0,
    canRedo: redoStack.current.length > 0,
  };
}
