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
//     the new canvas saved, but a success still records the returned draft
//     fingerprint: the server now holds this tab's write, so the next save must
//     carry that hash (KF-29 — otherwise it is refused as a false conflict).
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

export const PUBLISH_CONFLICT_MESSAGE = 'Not published: this draft was changed somewhere else. Reload the latest draft first.';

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
  return { conflict: null, message: err?.data?.errors?.join(' · ') || err?.message || 'Publish failed' };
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
 */
export function createAutosaveController({
  getState, dispatch, save,
  setTimer = setTimeout, clearTimer = clearTimeout, log = console,
}) {
  let timer = null;
  let inFlight = null;
  let active = true;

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

    const flowUuid = s.flowMeta.flow_uuid;
    const rev = s.rev;
    const layoutRev = s.layoutRev;
    const epoch = s.seedEpoch;
    let error = null;
    let result = null;
    dispatch({ type: 'MARK_SAVING' });
    inFlight = Promise.resolve().then(() => save(flowUuid, s)).then((r) => { result = r; }, (e) => { error = e; });
    await inFlight;
    inFlight = null;

    const now = getState();
    if (!active || now?.flowMeta?.flow_uuid !== flowUuid) return;   // unmounted / another flow: ignore
    if (now?.seedEpoch !== epoch) {
      // Same flow, but reloaded or a version was restored while this save was in
      // flight: the canvas is not what was saved, so nothing is marked saved and
      // no error is shown — but a success did change the stored draft, so adopt
      // its fingerprint (KF-29). Then re-arm autosave for a (dirty) restored graph.
      dispatch({ type: 'STALE_SAVE_REPLY', draftHash: error ? undefined : result?.flow?.draft_hash });
      schedule();
      return;
    }
    if (!error) { dispatch({ type: 'MARK_SAVED', rev, layoutRev, draftHash: result?.flow?.draft_hash }); return; }

    log?.error?.('[ivr] save failed', error);
    const status = nextSaveStatus(now.saveStatus, error, rev);
    const conflict = draftConflictOf(error);
    // Will autosave really retry? Not for layout-only changes (not dirty) — KF-32 F6.
    const willRetry = autosaveDelayMs({ ...now, saving: false, saveStatus: status, saveConflict: conflict || now.saveConflict }) !== null;
    dispatch({ type: 'MARK_SAVE_ERROR', message: describeSaveFailure(error, status, { willRetry }), status, conflict });
    if (manual) throw error;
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
