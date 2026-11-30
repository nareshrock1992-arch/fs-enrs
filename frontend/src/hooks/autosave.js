// ── IVR builder autosave policy + controller ─────────────────────────────────
//
// Pure (no React) so it can be unit-tested directly. useIvrGraph wires it to
// its reducer state; the controller owns the timer and the single in-flight
// request.
//
// Rules:
//   - Never more than one save request in flight; a manual save waits for it.
//   - A response after unmount or for another flow is ignored. A response for the
//     SAME flow after a reload / version restore (seedEpoch changed) never marks
//     the new canvas saved. After a version restore only (loadEpoch unchanged) a
//     success still records the returned draft fingerprint: the server now holds
//     this tab's write, so the next save must carry that hash (KF-29). After a
//     reload (SEED) the loaded fingerprint wins — worst case a safe false
//     conflict, never a newer hash adopted for a draft this tab did not load (ARCH F2).
//   - Lost reply, then more edits (QA F1): a save that failed transiently may
//     have been stored anyway. If a later save of a DIFFERENT graph is refused as
//     a draft conflict, the stored draft is fetched once; if it is exactly a graph
//     this tab sent (key-order independent, as jsonb stores it), its fingerprint
//     is adopted and the current edits are sent once more. Otherwise: real conflict.
//     Only graphs sent since the current load count (same loadEpoch): after a
//     reload no lost save is adopted, the banner shows instead (safe). A version
//     restore does not change loadEpoch, so the recovery still works after one.
//   - While a draft conflict is shown (saveConflict) nothing is sent — not by
//     autosave, Ctrl+S or the Save button — until the admin reloads (KF-32 F7).
//   - A save only clears `dirty` if no edit happened while it was in flight
//     (revision check in the reducer's MARK_SAVED).
//   - Permanent errors (4xx — e.g. 409 MEDIA_DELETED, 400 validation) are not
//     retried automatically: autosave pauses until the graph changes again or
//     the user clicks Save.
//   - Transient errors (network / timeout / 5xx — e.g. 503 MEDIA_BUSY) retry
//     with bounded exponential backoff, then pause after MAX_TRANSIENT_FAILURES.
//   - The graph stays dirty on every failure; nothing is ever marked saved
//     without a successful response.

export const AUTOSAVE_DEBOUNCE_MS   = 800;
export const RETRY_BASE_MS          = 2000;
export const RETRY_MAX_MS           = 30000;
export const MAX_TRANSIENT_FAILURES = 5;

export const INITIAL_SAVE_STATUS = Object.freeze({ failures: 0, kind: null, blockedRev: null });

/** 'transient' (worth retrying automatically) or 'permanent'. */
export function classifySaveError(err) {
  const status = err?.status;
  if (!status) return 'transient';                                   // network error / no response
  if (status === 408 || status === 425 || status === 429 || status >= 500) return 'transient';
  return 'permanent';
}

/** Backoff for the n-th consecutive transient failure (n ≥ 1). */
export function retryDelayMs(failures) {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));
}

/**
 * Delay before the next automatic save, or null when no automatic save should
 * be scheduled (clean, already saving, no flow loaded, or paused at this revision).
 */
export function autosaveDelayMs(state) {
  if (!state?.dirty || state.saving || !state.flowMeta?.flow_uuid) return null;
  if (state.saveConflict) return null;                               // draft changed elsewhere: reload first
  const st = state.saveStatus || INITIAL_SAVE_STATUS;
  if (st.blockedRev !== null && st.blockedRev === state.rev) return null;
  if (st.kind === 'transient' && st.failures > 0) return Math.max(AUTOSAVE_DEBOUNCE_MS, retryDelayMs(st.failures));
  return AUTOSAVE_DEBOUNCE_MS;
}

/** Next save status after a failed save of revision `rev`. */
export function nextSaveStatus(status, err, rev) {
  const prev = status || INITIAL_SAVE_STATUS;
  const kind = classifySaveError(err);
  const failures = kind === 'transient' ? prev.failures + 1 : prev.failures;
  const paused = kind === 'permanent' || failures >= MAX_TRANSIENT_FAILURES;
  return { failures, kind, blockedRev: paused ? rev : null };
}

/**
 * 409 DRAFT_CONFLICT: the stored draft changed since this tab loaded or saved it
 * (another window / another admin). Returns { updatedAt, updatedBy } or null.
 */
export function draftConflictOf(err) {
  if (err?.status !== 409 || err?.data?.error !== 'DRAFT_CONFLICT') return null;
  return { updatedAt: err.data.updated_at || null, updatedBy: err.data.updated_by_email || null };
}

/**
 * Stable JSON text of a value: object keys sorted at every level (key order
 * independent, like PostgreSQL jsonb); undefined members dropped as
 * JSON.stringify drops them before the request is sent.
 */
export function canonicalJson(value) {
  const norm = (v) => {
    if (Array.isArray(v)) return '[' + v.map(norm).join(',') + ']';
    if (v && typeof v === 'object') {
      return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + norm(v[k])).join(',') + '}';
    }
    return JSON.stringify(v);
  };
  return norm(JSON.parse(JSON.stringify(value ?? null)));
}

/**
 * Why Publish must wait (ARCH F1): the server publishes the STORED draft, so
 * what the canvas shows must be saved first. A plain sentence, or null when
 * publishing is allowed.
 */
export function publishBlockedReason({ dirty, layoutDirty, saving } = {}) {
  if (saving) return 'Saving your changes… Publish when saving is done.';
  if (dirty || layoutDirty) return 'Save your changes before publishing.';
  return null;
}

export const PUBLISH_CONFLICT_MESSAGE = 'Not published: this draft was changed somewhere else. Reload the latest draft first.';
export const PUBLISH_FAILED_MESSAGE   = 'Not published. Please try again.';

// Plain words for server codes, used only when the reply carries no message.
const PLAIN_ERROR_WORDS = Object.freeze({
  DB_RETRY:      'The server was busy. Please try again.',
  MEDIA_BUSY:    'A media file used by this flow is being changed right now. Please try again shortly.',
  MEDIA_CHANGED: 'A media file used by this flow changed while publishing. Please try again.',
});
// A bare code ("MEDIA_BUSY") or the client's "HTTP 503" fallback — never shown to the admin.
const looksLikeCode = (m) => /^[A-Z][A-Z0-9_]*$/.test(m) || /^HTTP \d+$/.test(m);

/**
 * Publish dialog error (KF-31 / KF-32 F10). `stage` = 'save' (the save before
 * publishing failed) or 'publish'. A draft conflict is returned as `conflict`
 * (the caller shows the conflict banner) with plain words, never the raw code.
 */
export function describePublishFailure(err, stage = 'publish') {
  const conflict = draftConflictOf(err);
  if (conflict) return { conflict, message: PUBLISH_CONFLICT_MESSAGE };
  if (stage === 'save') {
    return { conflict: null, message: 'Could not save before publishing: ' + (err?.data?.message || err?.message || 'Save failed') };
  }
  // api/client.js sets err.message to the reply's `error` code, so prefer the
  // reply's own sentence and never show a bare code (QA-3 F1).
  const joined = Array.isArray(err?.data?.errors) ? err.data.errors.join(' · ') : '';
  const raw = typeof err?.message === 'string' ? err.message : '';
  const message = joined || err?.data?.message || PLAIN_ERROR_WORDS[err?.data?.error] ||
    (raw && !looksLikeCode(raw) ? raw : '') || PUBLISH_FAILED_MESSAGE;
  return { conflict: null, message };
}

/**
 * Human message for the toolbar ("Save failed" tooltip). `willRetry` is false when
 * no automatic retry will run (e.g. a manual Save of node positions only, which
 * never autosave) — then the message must not promise one (KF-32 F6).
 */
export function describeSaveFailure(err, status, { willRetry = true } = {}) {
  const base = err?.data?.errors?.[0] || err?.data?.message || err?.message || 'Save failed';
  if (status.kind === 'permanent') {
    return `${base} — changes are NOT saved. Autosave is paused until you edit the flow or click Save.`;
  }
  if (status.blockedRev !== null) {
    return `${base} — changes are NOT saved. Autosave paused after ${status.failures} failed attempts; click Save to retry.`;
  }
  if (!willRetry) return `${base} — changes are NOT saved. Click Save to retry.`;
  return `${base} — changes are NOT saved yet; retrying in ${Math.round(retryDelayMs(status.failures) / 1000)}s.`;
}

/**
 * @param getState  () => current reducer state ({ dirty, saving, rev, seedEpoch, saveStatus, flowMeta, … })
 * @param dispatch  reducer dispatch
 * @param save      (flowUuid, stateSnapshot) => Promise — performs the API call
 * @param graphOf   optional (stateSnapshot) => the graph object save() sends
 * @param fetchDraft optional (flowUuid) => Promise<{ flow: { graph, draft_hash } }>;
 *                  with graphOf it enables the lost-reply recovery (QA F1)
 */
export function createAutosaveController({
  getState, dispatch, save, graphOf = null, fetchDraft = null,
  setTimer = setTimeout, clearTimer = clearTimeout, log = console,
}) {
  let timer = null;
  let inFlight = null;
  let active = true;
  // Graphs whose save failed transiently (maybe stored, reply lost), with the
  // flow and fingerprint they were sent with. Cleared by any successful save.
  const MAX_UNCONFIRMED = 10;
  let unconfirmed = [];      // [{ flowUuid, loadEpoch, expected, canon }]

  const cancel = () => { if (timer) { clearTimer(timer); timer = null; } };

  async function run({ manual = false } = {}) {
    cancel();
    while (inFlight) {                       // never overlap: wait for the current request
      await inFlight;
      if (!active) return;
    }
    cancel();                                // a timer armed by the previous save's result is superseded
    const s = getState();
    // Autosave runs only for real edits (dirty). Layout-only changes (node moves)
    // are saved by the admin's Save click, or ride along with the next real edit.
    const hasWork = s?.dirty || (manual && s?.layoutDirty);
    if (!active || !hasWork || !s.flowMeta?.flow_uuid) return;
    if (s.saveConflict) return;              // KF-32 F7: never send while the conflict banner is up
    if (!manual && autosaveDelayMs(s) === null) return;   // paused (or saving): idle until a change / manual save

    return attempt(s, { manual, mayRecover: true });
  }

  /** Send one save request for state snapshot `s` and apply its outcome. */
  async function attempt(s, { manual, mayRecover }) {
    const flowUuid = s.flowMeta.flow_uuid;
    const rev = s.rev;
    const layoutRev = s.layoutRev;
    const epoch = s.seedEpoch;
    const loadEpoch = s.loadEpoch;
    const expected = s.flowMeta.draft_hash;
    let sentCanon = null;
    if (graphOf) { try { sentCanon = canonicalJson(graphOf(s)); } catch { sentCanon = null; } }
    let error = null;
    let result = null;
    dispatch({ type: 'MARK_SAVING' });
    inFlight = Promise.resolve().then(() => save(flowUuid, s)).then((r) => { result = r; }, (e) => { error = e; });
    await inFlight;
    inFlight = null;

    const now = getState();
    if (!active || now?.flowMeta?.flow_uuid !== flowUuid) return;   // unmounted / another flow: ignore
    if (!error) unconfirmed = [];                                    // the server answered: nothing unconfirmed
    else if (sentCanon && classifySaveError(error) === 'transient') {
      unconfirmed = [...unconfirmed.filter((u) => u.canon !== sentCanon), { flowUuid, loadEpoch, expected, canon: sentCanon }]
        .slice(-MAX_UNCONFIRMED);
    }
    if (now?.seedEpoch !== epoch) {
      // Same flow, but reloaded or a version was restored while this save was in
      // flight: the canvas is not what was saved, so nothing is marked saved and
      // no error is shown. After a restore only, a success changed the stored
      // draft this tab is based on, so adopt its fingerprint (KF-29); after a
      // reload keep the loaded one (ARCH F2). Then re-arm autosave.
      const adoptHash = !error && now?.loadEpoch === loadEpoch;
      dispatch({ type: 'STALE_SAVE_REPLY', draftHash: adoptHash ? result?.flow?.draft_hash : undefined });
      schedule();
      return;
    }
    if (!error) { dispatch({ type: 'MARK_SAVED', rev, layoutRev, draftHash: result?.flow?.draft_hash }); return; }

    // QA F1: refused as a conflict, but the stored draft may be this tab's own
    // earlier save whose reply was lost. One GET, one resend — never a loop.
    if (mayRecover && draftConflictOf(error) && fetchDraft && sentCanon) {
      const recovery = adoptLostSave(flowUuid, expected, epoch);
      inFlight = recovery.then(() => {}, () => {});    // a manual Save waits for the check too
      const adopted = await recovery.catch(() => null);      // the stored fingerprint, or null
      if (adopted && active) {
        // Pass the adopted fingerprint explicitly: React state (getState) may not have re-rendered yet.
        const latest = getState();
        return attempt({ ...latest, flowMeta: { ...latest.flowMeta, draft_hash: adopted } }, { manual, mayRecover: false });   // sets inFlight again
      }
      inFlight = null;
      const after = getState();
      if (!active || after?.flowMeta?.flow_uuid !== flowUuid) return;
      if (after?.seedEpoch !== epoch) { dispatch({ type: 'STALE_SAVE_REPLY' }); schedule(); return; }
    }

    log?.error?.('[ivr] save failed', error);
    const cur = getState();                    // fresh: a recovery check may have run meanwhile
    const status = nextSaveStatus(cur.saveStatus, error, rev);
    const conflict = draftConflictOf(error);
    // Will autosave really retry? Not for layout-only changes (not dirty) — KF-32 F6.
    const willRetry = autosaveDelayMs({ ...cur, saving: false, saveStatus: status, saveConflict: conflict || cur.saveConflict }) !== null;
    dispatch({ type: 'MARK_SAVE_ERROR', message: describeSaveFailure(error, status, { willRetry }), status, conflict });
    if (manual) throw error;
  }

  /**
   * After a 409: is the stored draft exactly a graph this tab sent with the same
   * fingerprint, whose reply was lost? Then adopt the stored fingerprint and
   * return it. Only saves sent since the current load count: a candidate from
   * before a reload is never adopted (strict rule, see header). Any doubt (GET
   * fails, the tab moved on, other content) → false.
   */
  async function adoptLostSave(flowUuid, expected, epoch) {
    const loadEpoch = getState()?.loadEpoch;
    const candidates = unconfirmed.filter((u) => u.flowUuid === flowUuid && u.expected === expected &&
                                                 u.loadEpoch === loadEpoch);
    if (!candidates.length) return false;
    let stored;
    try { stored = (await fetchDraft(flowUuid))?.flow; } catch { return false; }
    const now = getState();
    if (!active || !stored?.draft_hash || now?.flowMeta?.flow_uuid !== flowUuid || now?.seedEpoch !== epoch ||
        now?.loadEpoch !== loadEpoch || now?.flowMeta?.draft_hash !== expected || now?.saveConflict) return false;
    let storedCanon;
    try { storedCanon = canonicalJson(stored.graph); } catch { return false; }
    if (!candidates.some((u) => u.canon === storedCanon)) return false;
    unconfirmed = [];
    dispatch({ type: 'ADOPT_DRAFT_HASH', draftHash: stored.draft_hash });
    return stored.draft_hash;
  }

  /** (Re)arm the debounce/backoff timer from the current state. */
  function schedule() {
    cancel();
    if (!active || inFlight) return;
    const delay = autosaveDelayMs(getState());
    if (delay === null) return;
    timer = setTimer(() => { timer = null; run().catch(() => {}); }, delay);
  }

  return {
    run,
    schedule,
    activate() { active = true; },
    dispose() { active = false; cancel(); },
    get inFlight() { return !!inFlight; },
  };
}
