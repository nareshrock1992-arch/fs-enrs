import { notify } from '../../ui/Toast.jsx';
import { useState } from 'react';
import { CheckCircle2, Upload, History, Phone, AlertTriangle, Loader2, Save, FlaskConical, Pencil, ListChecks, ArrowLeft } from 'lucide-react';
import Modal from '../../ui/Modal.jsx';
import { api } from '../../../api/client.js';
import { describePublishFailure, publishBlockedReason } from '../../../hooks/autosave.js';

function humaniseError(err) {
  return err.replace(/^node [^\s:]+[.:]?\s*/, '').trim() || err;
}

export default function BuilderToolbar({
  flow,
  dirty,
  saving,
  saveError,
  layoutDirty = false,     // only node positions changed — saved on Save click or with the next real edit
  draftConflict = false,   // draft changed elsewhere: publishing now would publish THAT draft
  errors,
  warnings,
  onValidate,
  onPublished,
  onShowHistory,
  onShowBind,
  onFlowChange,
  onSaveNow,
  onDraftConflict,         // (conflict) => void — publish refused: the stored draft changed elsewhere
  onToggleErrors,
  showErrors,
  onBack,
}) {
  const [showPublish, setShowPublish] = useState(false);
  const [changeNotes, setChangeNotes] = useState('');
  const [publishing,  setPublishing]  = useState(false);
  const [pubError,    setPubError]    = useState('');
  const [validating,  setValidating]  = useState(false);
  const [lastValidation, setLastValidation] = useState(null);
  const [savingTestFlag, setSavingTestFlag] = useState(false);

  // Rename flow from builder
  const [showRename,  setShowRename]  = useState(false);
  const [renameName,  setRenameName]  = useState('');
  const [renameError, setRenameError] = useState('');
  const [renaming,    setRenaming]    = useState(false);

  function openRename() {
    setRenameName(flow?.name || '');
    setRenameError('');
    setShowRename(true);
  }

  async function handleRename(e) {
    e.preventDefault();
    const name = renameName.trim();
    if (!name) { setRenameError('Flow name is required.'); return; }
    if (name === flow?.name) { setShowRename(false); return; }
    setRenaming(true);
    setRenameError('');
    try {
      const r = await api.ivr.update(flow.flow_uuid, { name });
      onFlowChange?.(r.flow);
      setShowRename(false);
    } catch (err) {
      setRenameError(err.message || 'Failed to rename flow.');
    } finally {
      setRenaming(false);
    }
  }

  async function toggleTestFlow() {
    if (!flow?.flow_uuid) return;
    setSavingTestFlag(true);
    try {
      const r = await api.ivr.update(flow.flow_uuid, { is_test_flow: !flow.is_test_flow });
      onFlowChange?.(r.flow);
    } catch (e) {
      notify(e.message);
    } finally {
      setSavingTestFlag(false);
    }
  }

  const errorCount = Object.values(errors).flat().length;
  const latestVer    = flow?.latest_version;

  async function handleValidate() {
    setValidating(true);
    const result = await onValidate();
    setLastValidation(result);
    setValidating(false);
  }

  // The server publishes the STORED draft: never publish while what this window
  // shows is not saved yet (saving, unsaved edits or node moves, failed save).
  const publishWait = publishBlockedReason({ dirty, layoutDirty, saving });

  async function handlePublish() {
    if (publishWait) { setPubError(publishWait); return; }
    setPubError('');
    setPublishing(true);
    try {
      // Send the fingerprint of the draft this window shows, so the server refuses
      // to publish a newer draft saved elsewhere (KF-31).
      const r = await api.ivr.publish(flow.flow_uuid, changeNotes, flow.draft_hash);
      onPublished?.(r.version);
      setShowPublish(false);
      setChangeNotes('');
      setLastValidation(null);
    } catch (e) {
      const { conflict, message } = describePublishFailure(e, 'publish');
      // A conflict raises the same banner as a save conflict; the dialog then shows
      // "Publishing is blocked", so no second message (plain words if no banner).
      if (conflict && onDraftConflict) { onDraftConflict(conflict); setPubError(''); }
      else setPubError(message);
    } finally {
      setPublishing(false);
    }
  }

  // Open publish modal — validate the CURRENT in-memory graph first, then save.
  // Validate-first means the user sees detailed per-node errors before we attempt
  // any save, even if autosave has been failing for unrelated reasons.
  async function openPublish() {
    setLastValidation(null);
    setPubError('');
    setShowPublish(true);   // open immediately so user sees "Validating…" state

    // Validate current in-memory graph (backend receives graph in request body).
    setValidating(true);
    const result = await onValidate();
    setLastValidation(result);
    setValidating(false);

    // Block: do not save or publish if the current graph has errors.
    if (!result || !result.valid) return;

    // Graph is valid — flush pending autosave so the DB has the latest graph
    // before we snapshot it as a published version.
    if ((dirty || layoutDirty || saving) && onSaveNow) {
      try {
        await onSaveNow();
      } catch (e) {
        // A draft conflict is already shown by the banner (set by the failed save)
        // and the "Publishing is blocked" note — never the raw code (KF-32 F10).
        const { conflict, message } = describePublishFailure(e, 'save');
        setPubError(conflict && onDraftConflict ? '' : message);
      }
    }
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2 border-b border-surface-border
                      bg-surface-panel shrink-0 min-w-0">
        {/* Back + breadcrumb (merged from the former separate top bar) */}
        {onBack && (
          <button onClick={onBack} title="Back to IVR Flows" aria-label="Back to IVR Flows"
                  className="btn-ghost p-1.5 text-text-muted hover:text-text-primary shrink-0
                             focus:outline-none focus:ring-2 focus:ring-primary/25 rounded-md">
            <ArrowLeft size={15} />
          </button>
        )}
        <span className="text-[11px] text-text-muted shrink-0 hidden sm:inline">IVR Flows /</span>

        {/* Flow name + rename */}
        <div className="flex items-center gap-1.5 flex-1 min-w-[10rem] group">
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-text-primary truncate leading-tight">
              {flow?.name || 'IVR Flow'}
            </p>
            <p className="text-[10px] text-text-muted leading-tight">
              {flow?.organization_name || 'IVR Builder'}
            </p>
          </div>
          {flow?.flow_uuid && (
            <button
              onClick={openRename}
              title="Rename flow"
              className="opacity-0 group-hover:opacity-100 focus:opacity-100 btn-ghost p-1
                         text-text-muted hover:text-brand transition-opacity shrink-0"
            >
              <Pencil size={12} />
            </button>
          )}
        </div>

        {/* Save status */}
        <div className="flex items-center gap-1 text-[10px] shrink-0">
          {saving && <><Loader2 size={11} className="animate-spin text-text-muted" /><span className="text-text-muted">Saving…</span></>}
          {!saving && saveError && <><AlertTriangle size={11} className="text-red-400" /><span className="text-red-400" title={saveError}>Save failed</span></>}
          {!saving && !saveError && dirty && <><Save size={11} className="text-yellow-500" /><span className="text-yellow-500">Unsaved</span></>}
          {!saving && !saveError && !dirty && layoutDirty && (
            <><Save size={11} className="text-yellow-500" /><span className="text-yellow-500" title="Node positions are saved when you click Save or with your next change to the flow.">Layout not saved</span></>
          )}
          {!saving && !saveError && !dirty && !layoutDirty && <span className="text-text-muted">Saved</span>}
          {onSaveNow && (
            <button
              type="button"
              onClick={() => onSaveNow().catch(() => {})}
              disabled={saving || draftConflict || !(dirty || layoutDirty || saveError)}
              title="Save the draft now (Ctrl+S). Changes to the flow also save automatically; node positions only when you click Save."
              className="ml-1 btn-ghost text-[11px] px-2 py-0.5 rounded border border-surface-border
                         disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Save
            </button>
          )}
        </div>

        {/* Published version pill */}
        <div className={`text-[10px] px-2.5 py-1 rounded-full font-medium shrink-0
          ${latestVer
            ? 'bg-green-500/15 text-green-500 border border-green-500/20'
            : 'bg-surface-hover text-text-muted border border-surface-border'}`}>
          {latestVer ? `● Published v${latestVer.version_number}` : '○ Draft'}
        </div>

        {/* Error badge — clickable to open error panel */}
        {errorCount > 0 && (
          <button
            onClick={onToggleErrors}
            className={`flex items-center gap-1 text-[10px] px-2 py-1 rounded-full border shrink-0 transition-colors
              ${showErrors
                ? 'bg-red-500/25 text-red-400 border-red-500/40'
                : 'bg-red-500/15 text-red-400 border-red-500/20 hover:bg-red-500/25'}`}
          >
            <AlertTriangle size={10} /> {errorCount} error{errorCount !== 1 ? 's' : ''}
          </button>
        )}

        {/* Validate */}
        <button
          onClick={handleValidate}
          disabled={validating}
          className="btn-ghost text-xs flex items-center gap-1.5 px-3 py-1.5 shrink-0"
        >
          {validating
            ? <Loader2 size={12} className="animate-spin" />
            : <CheckCircle2 size={12} />}
          Validate
        </button>

        {/* History */}
        <button
          onClick={onShowHistory}
          className="btn-ghost text-xs flex items-center gap-1.5 px-3 py-1.5 shrink-0"
        >
          <History size={12} /> History
        </button>

        {/* Bind numbers */}
        <button
          onClick={onShowBind}
          className="btn-ghost text-xs flex items-center gap-1.5 px-3 py-1.5 shrink-0"
        >
          <Phone size={12} />
          <span>{flow?.bound_numbers?.length || 0} numbers</span>
        </button>

        {/* Test Flow toggle — marks this flow eligible for the Test Mode
            caller-ID override at deploy time (Settings → Test Mode) */}
        <button
          onClick={toggleTestFlow}
          disabled={savingTestFlag}
          title="Mark this flow as a test flow — eligible for the Test Mode caller-ID override"
          className={`flex items-center gap-1.5 text-[10px] px-2.5 py-1.5 rounded-full font-medium
                     border shrink-0 transition-colors disabled:opacity-50
                     ${flow?.is_test_flow
                       ? 'bg-amber-500/15 text-amber-500 border-amber-500/30'
                       : 'bg-surface-hover text-text-muted border-surface-border'}`}
        >
          <FlaskConical size={11} />
          {flow?.is_test_flow ? 'Test Flow' : 'Mark as Test'}
        </button>

        {/* Publish */}
        <button
          onClick={openPublish}
          className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg
                     bg-brand text-white hover:bg-brand/90 font-medium transition-colors shrink-0"
        >
          <Upload size={12} /> Publish
        </button>
      </div>

      {/* Validation warnings bar */}
      {warnings.length > 0 && (
        <div className="px-4 py-1.5 bg-yellow-500/10 border-b border-yellow-500/20 flex items-center gap-2">
          <AlertTriangle size={11} className="text-yellow-500 shrink-0" />
          <p className="text-[10px] text-yellow-500 truncate">{warnings[0]}</p>
          {warnings.length > 1 && (
            <span className="text-[10px] text-yellow-500 shrink-0">+{warnings.length - 1} more</span>
          )}
        </div>
      )}

      {/* Rename modal */}
      {showRename && (
        <Modal title="Rename Flow" onClose={() => setShowRename(false)} size="sm">
          <form onSubmit={handleRename} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-text-muted mb-1.5 uppercase tracking-wide">
                Flow Name
              </label>
              <input
                autoFocus
                value={renameName}
                onChange={e => { setRenameName(e.target.value); setRenameError(''); }}
                maxLength={128}
                className="w-full bg-surface border border-surface-border rounded-lg px-3 py-2
                           text-sm text-text-primary focus:outline-none focus:border-brand transition-colors"
              />
              {renameError && (
                <p className="text-xs text-red-400 mt-1.5">{renameError}</p>
              )}
            </div>
            <div className="flex gap-2 justify-end pt-1">
              <button type="button" onClick={() => setShowRename(false)} className="btn-ghost text-sm px-4 py-2">
                Cancel
              </button>
              <button
                type="submit"
                disabled={renaming}
                className="flex items-center gap-1.5 text-sm px-4 py-2 rounded-lg
                           bg-brand text-white hover:bg-brand/90 font-medium transition-colors
                           disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {renaming
                  ? <><Loader2 size={13} className="animate-spin" /> Saving…</>
                  : 'Save Name'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Publish modal */}
      {showPublish && (
        <Modal title="Publish Flow" onClose={() => setShowPublish(false)} size="sm">
          <div className="space-y-4">
            <p className="text-xs text-text-muted">
              Publishing <strong className="text-text-primary">"{flow?.name}"</strong> will make
              this version live on SIPCommunication immediately on the next inbound call.
            </p>

            {/* Validation summary */}
            <div className={`rounded-lg px-3 py-2.5 text-xs border
              ${validating || !lastValidation
                ? 'bg-surface border-surface-border text-text-muted'
                : lastValidation.valid
                ? 'bg-green-500/10 border-green-500/20 text-green-500'
                : 'bg-red-500/10 border-red-500/20 text-red-400'}`}>
              {validating && (
                <span className="flex items-center gap-1.5">
                  <Loader2 size={11} className="animate-spin" /> Validating graph…
                </span>
              )}
              {!validating && !lastValidation && (
                <span className="flex items-center gap-1.5">
                  <ListChecks size={11} /> Ready to validate — click Validate to check before publishing
                </span>
              )}
              {!validating && lastValidation?.valid && (
                <span className="flex items-center gap-1.5">
                  <CheckCircle2 size={11} />
                  Valid — {lastValidation.stats?.node_count || 0} nodes, no errors
                  {lastValidation.warnings?.length > 0 && ` · ${lastValidation.warnings.length} warning(s)`}
                </span>
              )}
              {!validating && lastValidation && !lastValidation.valid && (
                <div>
                  <p className="font-medium mb-1.5">
                    {lastValidation.errors?.length} error{lastValidation.errors?.length !== 1 ? 's' : ''} — fix before publishing:
                  </p>
                  <div className="max-h-32 overflow-y-auto space-y-0.5">
                    {lastValidation.errors?.map((e, i) => (
                      <p key={i} className="text-[10px]">• {humaniseError(e)}</p>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div>
              <label className="block text-xs text-text-muted mb-1.5">Change notes (optional)</label>
              <textarea
                value={changeNotes}
                onChange={e => setChangeNotes(e.target.value)}
                placeholder="e.g. Added retry loop for invalid DTMF"
                rows={3}
                className="w-full bg-surface border border-surface-border rounded-lg px-3 py-2
                           text-xs text-text-primary placeholder:text-text-muted focus:outline-none
                           focus:border-brand resize-none"
              />
            </div>

            {draftConflict && (
              <p className="text-xs text-red-400 bg-red-500/10 px-3 py-2 rounded-lg border border-red-500/20">
                Publishing is blocked: this draft was changed somewhere else. Reload the latest draft first.
              </p>
            )}

            {pubError && (
              <p className="text-xs text-red-400 bg-red-500/10 px-3 py-2 rounded-lg border border-red-500/20">
                {pubError}
              </p>
            )}

            {/* Why Publish is greyed out while the draft is not saved (one line, no duplicate of pubError) */}
            {!pubError && !draftConflict && !validating && lastValidation?.valid && publishWait && (
              <p className="text-xs text-text-muted flex items-center gap-1.5">
                {saving && <Loader2 size={11} className="animate-spin" />}
                {publishWait}
              </p>
            )}

            <div className="flex gap-2 justify-end">
              <button onClick={() => setShowPublish(false)} className="btn-ghost text-sm px-4 py-2">
                Cancel
              </button>
              <button
                onClick={handlePublish}
                disabled={draftConflict || publishing || validating || !!publishWait || (lastValidation && !lastValidation.valid)}
                title={publishWait || undefined}
                className="flex items-center gap-1.5 text-sm px-4 py-2 rounded-lg
                           bg-brand text-white hover:bg-brand/90 font-medium transition-colors
                           disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {publishing
                  ? <><Loader2 size={13} className="animate-spin" /> Publishing…</>
                  : <>
                      <Upload size={13} />
                      Publish v{(latestVer?.version_number || 0) + 1}
                    </>}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
