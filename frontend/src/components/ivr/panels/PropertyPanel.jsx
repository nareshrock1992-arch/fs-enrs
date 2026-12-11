import { Trash2, Star, Search, X, Play, Check, ChevronDown, ChevronRight, Copy } from 'lucide-react';
import { useState, useEffect, useRef, useCallback } from 'react';
import { useNodeTypes } from '../../../hooks/useNodeTypes.js';
import { useConfigOptions } from '../../../hooks/useConfigOptions.js';
import { api } from '../../../api/client.js';
import { useMediaUrl } from '../../../api/mediaAccess.js';
import { IVR_VARIABLES, insertAtCursor } from '../ivrVariables.js';
import { GATHER_INTERNAL_EVENTS, gatherBranchKeysFor, gatherIsConfigurable, FIXED_BRANCH_KEYS, labelFor } from '../canvas/nodePorts.js';
import SchedulePicker from '../../schedules/SchedulePicker.jsx';
import { nodeStyle } from '../canvas/nodeStyle.js';
import { nodeOptionLabel, nodeDisplayNames } from '../canvas/nodeIdentity.js';
import { bucketNodeErrors } from './inspectorErrors.js';
import { groupFields, sectionDefaultOpen } from './fieldSections.js';
import { confirmAction } from '../../../components/ui/ConfirmDialog.jsx';
import MenuInspector from './menu/MenuInspector.jsx';
import ExitsTab, { exitRows } from './ExitsTab.jsx';
import { mapMenuErrors } from './menu/menuModel.js';

// Phase 3: this used to be one hand-built <XyzFields> component per node
// type (11 of them) — every new node type meant a new component here,
// and it's exactly how the "field exists in state but nothing renders it"
// bug class kept happening (ServiceRegistry.jsx, ContactList.jsx,
// LocationList.jsx all hit variants of this earlier in the project).
// A schema-driven form can't have that bug: every key in configSchema
// gets a field, structurally, or it doesn't render at all.

// ── Field components (presentational, type-agnostic) ─────────────────────────

function Field({ label, hint, example, required, errors, children }) {
  const [showExample, setShowExample] = useState(false);
  const hasErrors = Array.isArray(errors) && errors.length > 0;
  return (
    <div className="mb-3">
      <div className="flex items-center gap-1 mb-1">
        <label className="block text-[10px] font-medium text-text-muted uppercase tracking-wide">
          {label}
          {required && <span className="text-red-400 ml-0.5" title="Required" aria-label="required">*</span>}
        </label>
        {example && (
          <button
            type="button"
            onClick={() => setShowExample(s => !s)}
            title="Show example"
            aria-label="Show example"
            className={`shrink-0 w-3.5 h-3.5 flex items-center justify-center rounded-full border text-[8px] leading-none transition-colors
                        ${showExample ? 'border-brand text-brand' : 'border-surface-border text-text-muted hover:text-brand hover:border-brand'}`}
          >
            ?
          </button>
        )}
      </div>
      {children}
      {hasErrors && errors.map((e, i) => (
        <p key={i} className="text-[9px] text-red-400 mt-1 flex items-start gap-1">
          <span aria-hidden className="mt-px">⚠</span><span>{e}</span>
        </p>
      ))}
      {hint && <p className="text-[9px] text-text-muted mt-1 opacity-70">{hint}</p>}
      {example && showExample && (
        <pre className="mt-1 px-2 py-1.5 rounded bg-surface-hover border border-surface-border text-[9px] text-text-muted leading-relaxed whitespace-pre-wrap break-words font-mono">
{example}
        </pre>
      )}
    </div>
  );
}

function TextInput({ value, onChange, placeholder, mono }) {
  return (
    <input
      type="text"
      value={value || ''}
      onChange={e => onChange(e.target.value)}
      placeholder={placeholder}
      className={`w-full bg-surface border border-surface-border rounded-lg px-2.5 py-1.5
                  text-xs text-text-primary placeholder:text-text-muted focus:outline-none
                  focus:border-brand transition-colors
                  ${mono ? 'font-mono' : ''}`}
    />
  );
}

function NumberInput({ value, onChange, min, max }) {
  return (
    <input
      type="number"
      value={value ?? ''}
      onChange={e => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
      min={min} max={max}
      className="w-full bg-surface border border-surface-border rounded-lg px-2.5 py-1.5
                 text-xs text-text-primary focus:outline-none focus:border-brand transition-colors"
    />
  );
}

function Textarea({ value, onChange, placeholder, rows = 3 }) {
  return (
    <textarea
      value={value || ''}
      onChange={e => onChange(e.target.value)}
      placeholder={placeholder}
      rows={rows}
      className="w-full bg-surface border border-surface-border rounded-lg px-2.5 py-1.5
                 text-xs text-text-primary placeholder:text-text-muted focus:outline-none
                 focus:border-brand transition-colors resize-none"
    />
  );
}

// ── Variable picker — generic to any interpolation field ─────────────────────
// A searchable catalog (ivrVariables.js) whose entries insert the correct
// ${name} syntax at the cursor, with a human-readable label, description, and a
// live example so authors need no external docs.
function VariableInserter({ onInsert, compact = false }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const list = needle
    ? IVR_VARIABLES.filter(v =>
        `${v.label} ${v.name} ${v.description} ${v.category}`.toLowerCase().includes(needle))
    : IVR_VARIABLES;
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="flex items-center gap-1 px-2 py-1 rounded-md text-[10px]
                   bg-brand/10 text-brand border border-brand/20 hover:bg-brand/20 transition-colors"
      >
        <Search size={10} /> Insert variable ▾
      </button>
      {/* compact (Menu inspector): the button alone — the picker itself explains each variable. */}
      {!compact && (
        <p className="text-[9px] text-text-muted mt-1 opacity-70">
          Inserts a <code>{'${variable}'}</code> — e.g. <code>Welcome {'${caller_id_name}'}</code> → “Welcome John Smith”.
        </p>
      )}
      {open && (
        // Anchored directly below this field's picker button (top-full/left-0),
        // solid opaque background (bg-surface-panel — bg-surface has no DEFAULT
        // and renders transparent), and z-30 so it sits above the field below
        // instead of bleeding into it. Each VariableInserter has its own
        // relative parent + open state, so instances never overlap each other.
        <div className="absolute left-0 top-full z-30 mt-1 w-full border border-surface-border rounded-lg bg-surface-panel shadow-lg overflow-hidden">
          <div className="flex items-center gap-2 px-2.5 py-2 border-b border-surface-border bg-surface-panel">
            <Search size={12} className="text-text-muted shrink-0" />
            <input
              autoFocus
              value={q}
              onChange={e => setQ(e.target.value)}
              placeholder="Search variables…"
              className="flex-1 bg-transparent text-xs text-text-primary placeholder:text-text-muted outline-none"
            />
          </div>
          <div className="max-h-56 overflow-y-auto bg-surface-panel">
            {list.length === 0 && (
              <div className="px-3 py-4 text-center text-[10px] text-text-muted">No variables match.</div>
            )}
            {list.map(v => (
              <button
                key={v.name}
                type="button"
                onClick={() => { onInsert('${' + v.name + '}'); setOpen(false); setQ(''); }}
                className="w-full text-left px-2.5 py-2 border-b border-surface-border/50 hover:bg-brand/10 transition-colors"
              >
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-semibold text-text-primary">{v.label}</span>
                  <code className="text-[9px] text-brand">{'${' + v.name + '}'}</code>
                  <span className="ml-auto text-[8px] uppercase tracking-wide text-text-muted">{v.category}</span>
                </div>
                <div className="text-[9px] text-text-muted mt-0.5 leading-relaxed">{v.description}</div>
                <div className="text-[9px] text-text-muted mt-0.5 opacity-70">Example: {v.example}</div>
                <div className="text-[9px] text-amber-500/80 mt-0.5">Availability: {v.availability}</div>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// Textarea + variable picker, with cursor-aware ${var} insertion. Used for all
// interpolation-capable (textarea) fields so personalization is available
// everywhere, not just on one node.
function InterpolableTextarea({ value, onChange, placeholder, rows = 3, compact = false }) {
  const ref = useRef(null);
  const insert = token => {
    const el = ref.current;
    const start = el && typeof el.selectionStart === 'number' ? el.selectionStart : null;
    const end   = el && typeof el.selectionEnd === 'number' ? el.selectionEnd : null;
    const { text, caret } = insertAtCursor(value || '', start, end, token);
    onChange(text);
    if (el) requestAnimationFrame(() => { try { el.focus(); el.selectionStart = el.selectionEnd = caret; } catch { /* noop */ } });
  };
  return (
    <div className="space-y-1.5">
      <textarea
        ref={ref}
        value={value || ''}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        rows={rows}
        className="w-full bg-surface border border-surface-border rounded-lg px-2.5 py-1.5
                   text-xs text-text-primary placeholder:text-text-muted focus:outline-none
                   focus:border-brand transition-colors resize-none"
      />
      <VariableInserter onInsert={insert} compact={compact} />
    </div>
  );
}

function Select({ value, onChange, options }) {
  // A stored value that is no longer offered (e.g. a transfer published with "inline") is
  // shown as it is, instead of the browser displaying the first option over it.
  const shown = value && !options.some(o => o.value === value)
    ? [...options, { value, label: `${value} (current value, not offered for new nodes)` }]
    : options;
  return (
    <select
      value={value || ''}
      onChange={e => onChange(e.target.value)}
      className="w-full bg-surface border border-surface-border rounded-lg px-2.5 py-1.5
                 text-xs text-text-primary focus:outline-none focus:border-brand"
    >
      {shown.map(o => (
        <option key={o.value} value={o.value}>{o.label}</option>
      ))}
    </select>
  );
}

// NodePicker — dropdown to pick a target node instead of typing a raw ID.
function NodePicker({ value, onChange, nodes = {}, excludeId, placeholder = 'None (end here)', byType }) {
  const nodeList = Object.values(nodes).filter(n => n.id !== excludeId);
  // Unnamed nodes are listed under the same stand-in name the canvas shows
  // ("Hangup 2"), never an internal id.
  const names = nodeDisplayNames(nodes, byType);
  const resolvers = { displayName: id => names[id] };
  return (
    <select
      value={value || ''}
      onChange={e => onChange(e.target.value)}
      className="w-full bg-surface border border-surface-border rounded-lg px-2.5 py-1.5
                 text-xs text-text-primary focus:outline-none focus:border-brand"
    >
      <option value="">{placeholder}</option>
      {nodeList.map(n => {
        const cfg = byType[n.type] || {};
        // Shared identity resolver: name (nickname → legacy label → config
        // summary → #shortId) plus the type, so same-type nodes with different
        // destinations/prompts are distinguishable without opening each one.
        return (
          <option key={n.id} value={n.id}>
            {nodeOptionLabel(n, cfg, resolvers)}
          </option>
        );
      })}
    </select>
  );
}

// ERS/ENS configuration picker — replaces "open PostgreSQL, find the ID,
// paste it" with a dropdown of the actual configurations. Stores the same
// numeric id the raw number field stored, so existing flows keep working
// and the backend contract is unchanged.
function ConfigPicker({ kind, value, onChange, required }) {
  const { options, loading } = useConfigOptions(kind);
  const known = options.some(o => o.id === value);
  return (
    <select
      value={value ?? ''}
      onChange={e => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
      className="w-full bg-surface border border-surface-border rounded-lg px-2.5 py-1.5
                 text-xs text-text-primary focus:outline-none focus:border-brand"
    >
      <option value="">{loading ? 'Loading configurations…' : (required ? 'Select a configuration…' : 'None')}</option>
      {/* A saved value not in the list (deleted config / other tenant) stays
          visible rather than silently vanishing from the form. */}
      {value != null && !known && !loading && (
        <option value={value}>Unknown configuration #{value}</option>
      )}
      {options.map(o => (
        <option key={o.id} value={o.id}>
          {o.name}{o.description ? ` — ${o.description.slice(0, 40)}` : ''} (#{o.id})
        </option>
      ))}
    </select>
  );
}

// MediaPickerField — search and select from the Media Library.
// The selected file's /media/<filename> path is stored in the node's audio_url field.
// This replaces the manual-path text-input for audio_url fields.
function MediaPickerField({ value, onChange }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [previewId, setPreviewId] = useState(null);
  const { url: previewUrl } = useMediaUrl('media', previewId, 'stream');
  const audioRef = useRef(null);
  const timerRef = useRef(null);

  // Derive the display name from the stored /media/... path
  const displayName = value ? value.replace(/^\/media\//, '') : '';

  const search = useCallback(async (q) => {
    setLoading(true);
    try {
      const r = await api.mediaLibrary.list({ search: q || undefined, limit: 30, deployed: 'true' });
      setResults(r.files || []);
    } catch {
      setResults([]);
    } finally {
      setLoading(false);
    }
  }, []);

  // Debounced search on query change
  useEffect(() => {
    if (!open) return;
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => search(query), 250);
    return () => clearTimeout(timerRef.current);
  }, [query, open, search]);

  // Load initial results when picker opens
  useEffect(() => {
    if (open) search(query);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  function selectFile(file) {
    // Construct /media/<filename> path expected by validate and Lua resolve_audio().
    // resolve_audio() maps /media/<x> → SOUNDS_DIR/enrs/<x>, so the leaf of the
    // deployed FS path is the canonical identifier. Fall back to display name.
    const leaf = file.fs_path
      ? file.fs_path.split('/').pop()
      : file.path_or_uri
        ? file.path_or_uri.split('/').pop()
        : file.name || String(file.id);
    onChange('/media/' + leaf);
    setOpen(false);
    setPreviewId(null);
  }

  function togglePreview(fileId, e) {
    e.stopPropagation();
    if (previewId === fileId) {
      audioRef.current?.pause();
      setPreviewId(null);
    } else {
      setPreviewId(fileId);
    }
  }

  return (
    <div className="space-y-1">
      {/* Current value display + Browse button */}
      <div className="flex gap-1.5 items-center">
        <div className="flex-1 bg-surface border border-surface-border rounded-lg px-2.5 py-1.5
                        text-xs font-mono text-text-primary truncate min-w-0">
          {displayName || <span className="text-text-muted">No file selected</span>}
        </div>
        {value && (
          <button
            onClick={() => onChange('')}
            title="Clear"
            className="text-text-muted hover:text-red-400 p-1 shrink-0"
          >
            <X size={12} />
          </button>
        )}
        <button
          onClick={() => setOpen(o => !o)}
          className="shrink-0 flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs
                     bg-brand/10 text-brand border border-brand/20 hover:bg-brand/20 transition-colors"
        >
          <Search size={11} /> Browse
        </button>
      </div>

      {/* Dropdown picker */}
      {open && (
        <div className="border border-surface-border rounded-lg bg-surface shadow-lg overflow-hidden">
          {/* Search bar */}
          <div className="flex items-center gap-2 px-2.5 py-2 border-b border-surface-border">
            <Search size={12} className="text-text-muted shrink-0" />
            <input
              autoFocus
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search media…"
              className="flex-1 bg-transparent text-xs text-text-primary placeholder:text-text-muted outline-none"
            />
            {loading && <span className="text-[9px] text-text-muted">Loading…</span>}
          </div>

          {/* Results */}
          <div className="max-h-48 overflow-y-auto">
            {results.length === 0 && !loading && (
              <div className="px-3 py-4 text-center text-[10px] text-text-muted">
                {query ? 'No files match your search' : 'No deployed media files found'}
              </div>
            )}
            {results.map(file => {
              const leaf     = file.fs_path ? file.fs_path.split('/').pop() : file.name;
              const mediaUrl = '/media/' + leaf;
              const selected = value === mediaUrl;
              // duration_sec comes from a PostgreSQL NUMERIC column — node-postgres
              // returns NUMERIC as a string ("18.234"), not a JS Number. Normalize
              // to Number first; guard NaN so we never call .toFixed() on a non-number.
              const durRaw   = file.duration_sec;
              const durNum   = durRaw == null ? null : Number(durRaw);
              const dur      = (durNum != null && !isNaN(durNum) && durNum > 0)
                ? (durNum < 60
                    ? `${durNum.toFixed(0)}s`
                    : `${(durNum / 60).toFixed(1)}m`)
                : null;
              return (
                <div
                  key={file.id}
                  onClick={() => selectFile(file)}
                  className={`flex items-center gap-2 px-2.5 py-2 cursor-pointer hover:bg-surface-hover border-b border-surface-border/50 last:border-0 ${selected ? 'bg-brand/5' : ''}`}
                >
                  {/* Preview button */}
                  <button
                    onClick={e => togglePreview(file.id, e)}
                    className="shrink-0 text-text-muted hover:text-brand p-0.5"
                    title="Preview"
                  >
                    <Play size={10} className={previewId === file.id ? 'text-brand' : ''} />
                  </button>
                  <div className="flex-1 min-w-0">
                    <p className="text-xs text-text-primary truncate">{file.name}</p>
                    <p className="text-[9px] text-text-muted truncate">
                      {[file.category, dur].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  {selected && <Check size={11} className="text-brand shrink-0" />}
                </div>
              );
            })}
          </div>

          {/* Hidden audio element for preview */}
          {previewId && previewUrl && (
            <audio
              ref={audioRef}
              autoPlay
              src={previewUrl}
              onEnded={() => setPreviewId(null)}
              className="hidden"
            />
          )}
        </div>
      )}
    </div>
  );
}

// One branch/outcome row: a labeled key + a target-node <select>. Defined at
// MODULE SCOPE (not inside BranchesMapField) so React reconciles the native
// <select> in place across renders. When this was declared inside the parent's
// render body its function identity changed every render, so React remounted
// the <select> on each render — which, combined with the autosave re-renders,
// tore down the control mid-selection and made branch/route target dropdowns
// snap back to the placeholder (the "can't select a route" regression).
function BranchRow({ branchKey, label, removable, value, nodes, excludeId, byType, onChange, onRemove }) {
  // label: a plain-words exit name (e.g. "Can't check"); without it the raw key is shown, as before.
  return (
    <div className="flex gap-1.5 items-center">
      <span className={`text-[10px] ${label ? '' : 'font-mono '}bg-surface-hover px-1.5 py-1 rounded border border-surface-border text-text-muted w-28 text-center shrink-0 truncate`} title={label || branchKey}>
        {label || branchKey}
      </span>
      <div className="flex-1">
        <NodePicker
          value={value}
          onChange={onChange}
          nodes={nodes}
          excludeId={excludeId}
          placeholder="Select target node…"
          byType={byType}
        />
      </div>
      {removable && (
        <button onClick={onRemove} className="text-text-muted hover:text-red-400 p-0.5">
          <Trash2 size={11} />
        </button>
      )}
    </div>
  );
}

// Gather's branch key→target editor — the one genuinely bespoke widget
// (dynamic add/remove keys, not a fixed field), driven by fieldType
// 'branches_map' rather than a per-type component.
function BranchesMapField({ node, onUpdate, nodes, byType }) {
  const branches = node.branches || {};
  // Node types can declare fixed outcome keys (e.g. rest_api). When present, the
  // editor offers those keys BY NAME instead of gather's numeric digit keys.
  const declared = Array.isArray(byType?.[node.type]?.branchKeys) ? byType[node.type].branchKeys : [];
  // digitBranches (gather) → author-defined digit keys PLUS the declared reserved
  // outcome ports (e.g. max_attempts_exceeded). Without it (rest_api) the declared
  // keys are the complete, fixed set.
  const dynamic = !!byType?.[node.type]?.digitBranches;
  const fixedMode = declared.length > 0 && !dynamic;
  const hybridMode = declared.length > 0 && dynamic;

  const updateBranch = (k, v) => onUpdate(node.id, { branches: { ...branches, [k]: v } });
  const removeBranch = (k) => {
    const { [k]: _removed, ...rest } = branches;
    onUpdate(node.id, { branches: rest });
  };
  // BranchRow is a stable, module-scope component (see below) so its native
  // <select> reconciles in place instead of remounting every render.
  const row = (k, removable) => (
    <BranchRow
      key={k}
      branchKey={k}
      removable={removable}
      value={branches[k] || ''}
      nodes={nodes}
      excludeId={node.id}
      byType={byType}
      onChange={v => updateBranch(k, v)}
      onRemove={() => removeBranch(k)}
    />
  );

  // Named outcome exits (Check opening hours): one row per exit in plain words,
  // no catch-all row — every outcome is listed. Keys are unchanged.
  const namedOutcomes = FIXED_BRANCH_KEYS[node.type];
  if (namedOutcomes) {
    const portLabels = byType?.[node.type]?.portLabels;
    const keys = declared.length > 0 ? declared : namedOutcomes;
    return (
      <div className="space-y-1.5">
        {keys.map(k => (
          <BranchRow
            key={k}
            branchKey={k}
            label={labelFor(k, portLabels)}
            removable={false}
            value={branches[k] || ''}
            nodes={nodes}
            excludeId={node.id}
            byType={byType}
            onChange={v => updateBranch(k, v)}
            onRemove={() => {}}
          />
        ))}
      </div>
    );
  }

  if (fixedMode) {
    // Extra keys present in the data but not declared and not _default (e.g. a
    // stray "1" left over from before this node had named ports) — show them so
    // the author can see and remove them.
    const extraKeys = Object.keys(branches).filter(k => !declared.includes(k) && k !== '_default');
    return (
      <div className="space-y-1.5">
        {declared.map(k => row(k, false))}
        {extraKeys.map(k => row(k, true))}
        {row('_default', false)}
        <p className="text-[9px] text-text-muted opacity-70 mt-1">
          Wire each outcome to the node it should route to. Unwired outcomes fall back to
          <span className="font-mono"> _default</span>; if that is also unwired the call ends.
        </p>
      </div>
    );
  }

  // Free-form / hybrid (gather) mode. The visible key set is computed by the
  // SHARED, mode-aware gatherBranchKeysFor (same function the canvas uses) so the
  // panel and canvas never disagree. It never mixes the legacy (timeout/invalid)
  // and configurable (no_input/…/max_attempts_exceeded) key sets, and preserves
  // any already-wired key so no saved target is silently dropped.
  const RESERVED = new Set(['timeout', 'invalid', '_default', 'max_attempts_exceeded',
    ...GATHER_INTERNAL_EVENTS.map(e => e.key)]);
  const isGather = node.type === 'gather';
  const visibleKeys = isGather
    ? gatherBranchKeysFor(node)
    : Object.keys(branches);
  const digitKeys    = visibleKeys.filter(k => !RESERVED.has(k));
  const reservedKeys = visibleKeys.filter(k => RESERVED.has(k) && k !== '_default');
  const hasDefault   = visibleKeys.includes('_default');
  const configurable = isGather && gatherIsConfigurable(node);
  const external = isGather && node.retry_mode === 'external';
  const addBranch = () => {
    // Never reuse a key that already exists: after a deletion "rows + 1" could
    // name an existing option and wipe its destination.
    let n = digitKeys.length + 1;
    while (Object.prototype.hasOwnProperty.call(branches, String(n))) n++;
    const next = String(n);
    onUpdate(node.id, { branches: { ...branches, [next]: '' } });
  };
  return (
    <div className="space-y-1.5">
      {digitKeys.map(k => row(k, true))}
      <button onClick={addBranch} className="text-[10px] text-brand hover:text-brand/80 mt-1">
        + Add digit branch
      </button>
      {/* Reserved outcome rows for the ACTIVE model only (never both sets).
          Continue (_default) is always present in visibleKeys now, so its row
          renders below unconditionally — no "+ Add Continue" button needed. */}
      {reservedKeys.map(k => row(k, false))}
      {hasDefault && row('_default', false)}
      {isGather && (
        <p className="text-[9px] text-text-muted opacity-70 mt-1">
          {external
            ? 'External mode: one collection attempt. Continue routes any valid input (menu digit or a completed multi-digit collection). Wire Timeout (no input) and Invalid yourself — the node does not retry.'
            : configurable
            ? 'Internal mode: retries run inside this node; wire Max attempts exceeded for the exhaustion exit. Continue routes any valid input (menu selection or a completed multi-digit collection, e.g. a PIN). A reason branch (e.g. invalid_option) appears only when you set its Retry to No.'
            : 'Continue routes any valid input; Timeout = no input; Invalid = fell through. Choose a Retry handling mode to switch to the v2 model.'}
        </p>
      )}
    </div>
  );
}

// ── Generic field renderer — dispatches on fieldType, not node.type ──────────

function GenericField({ fieldDef, node, nodes, byType, onChange, onUpdate, fieldErrors }) {
  // showWhen: { field, value } — hide this field when the named sibling field
  // does not equal the specified value. Used to show/hide audio_url or text fields
  // based on an explicit source_type selector on the same node.
  if (fieldDef.showWhen && node[fieldDef.showWhen.field] !== fieldDef.showWhen.value) return null;

  // conditionalOn: the field's label/hint/placeholder swap based on another
  // field's current value (e.g. condition node's expected_value field
  // means something different when operator === 'ens_pin_valid').
  const cond = fieldDef.conditionalOn;
  const active = cond && node[cond.field] === cond.value;
  const isSchedule = fieldDef.fieldType === 'schedule_ref';
  const label = (active ? cond.label : fieldDef.label) || (isSchedule ? 'Opening hours' : undefined);
  const hint = (active ? cond.hint : fieldDef.hint) || (isSchedule ? 'Made in the Contact Center under Business hours' : undefined);
  const example = active ? (cond.example ?? fieldDef.example) : fieldDef.example;
  const placeholder = active ? cond.placeholder : fieldDef.placeholder;

  const value = node[fieldDef.key];
  const set = v => onChange({ [fieldDef.key]: v });

  let control;
  switch (fieldDef.fieldType) {
    case 'textarea':
      // Textarea fields are the interpolation-capable prompt fields (say text,
      // fallback_text, gather/hold prompts, goodbye, webhook body). Render the
      // variable picker alongside them, generically.
      control = <InterpolableTextarea value={value} onChange={set} placeholder={placeholder} />;
      break;
    case 'number':
      control = <NumberInput value={value} onChange={set} min={fieldDef.min} max={fieldDef.max} />;
      break;
    case 'select':
      control = <Select value={value} onChange={set} options={fieldDef.options || []} />;
      break;
    case 'node_ref':
      control = <NodePicker value={value} onChange={set} nodes={nodes} excludeId={node.id} placeholder={fieldDef.required ? 'Select target node…' : undefined} byType={byType} />;
      break;
    case 'ers_config_ref':
      control = <ConfigPicker kind="ers" value={value} onChange={set} required={fieldDef.required} />;
      break;
    case 'ens_config_ref':
      control = <ConfigPicker kind="ens" value={value} onChange={set} required={fieldDef.required} />;
      break;
    case 'schedule_ref':
      // Business-hours schedule from the Contact Center; stores the id as a number.
      control = (
        <SchedulePicker
          value={value}
          onChange={set}
          ariaLabel={label || 'Opening hours'}
          messageClassName="text-[9px]"
          selectClassName="w-full bg-surface border border-surface-border rounded-lg px-2.5 py-1.5 text-xs text-text-primary focus:outline-none focus:border-brand"
        />
      );
      break;
    case 'audio_url':
      // For play node: hide the audio_url field when source type is 'variable'.
      // (showWhen handles per-source_type visibility for other nodes at the top of this function.)
      if (node.audio_source_type === 'variable') return null;
      // MediaPickerField: search + select from Media Library instead of manual path entry.
      control = <MediaPickerField value={value} onChange={set} />;
      break;
    case 'mono_text':
      // For play node: hide audio_variable when source type is 'url' (not dynamic).
      if (fieldDef.key === 'audio_variable' && node.audio_source_type !== 'variable') return null;
      control = <TextInput value={value} onChange={set} placeholder={placeholder} mono />;
      break;
    case 'branches_map':
      control = <BranchesMapField node={node} onUpdate={onUpdate} nodes={nodes} byType={byType} />;
      break;
    case 'text':
    default:
      control = <TextInput value={value} onChange={set} placeholder={placeholder} />;
  }

  return (
    <>
      <Field label={label} hint={hint} example={example} required={fieldDef.required} errors={fieldErrors}>{control}</Field>
      {active && cond.infoBox && (
        <div className="mb-3 px-2.5 py-2 rounded-lg bg-brand/5 border border-brand/20 text-[9px] text-brand/80 leading-relaxed">
          {cond.infoBox}
        </div>
      )}
    </>
  );
}

// Transfer's static "call control ends here" note and similar per-type
// footnotes live as an optional `footnote` on the registry entry itself
// so this stays data-driven — see registry.js.

// ── PropertyPanel ─────────────────────────────────────────────────────────────

// Presentation-only field sectioning lives in ./fieldSections.js (pure +
// unit-tested): it decides which collapsible header a field is drawn under and
// whether that header starts open, never touching keys/values/validation.

function CollapsibleSection({ title, defaultOpen = true, forceOpen = false, children }) {
  const [open, setOpen] = useState(defaultOpen || forceOpen);
  // Auto-expand when a field inside this section has a validation error, so the
  // admin never has to hunt for which collapsed section hides the problem. We
  // only force OPEN — when the error clears we leave the section as-is rather
  // than snapping it shut (non-disruptive; preserves the user's manual toggle).
  useEffect(() => { if (forceOpen) setOpen(true); }, [forceOpen]);
  return (
    <div className="mb-2 border-b border-surface-border/60 last:border-0 pb-1">
      <button
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        className="w-full flex items-center gap-1.5 py-1.5 text-[11px] font-semibold uppercase
                   tracking-wide text-text-secondary hover:text-text-primary transition-colors
                   focus:outline-none focus:ring-2 focus:ring-primary/20 rounded"
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {title}
      </button>
      {open && <div className="pt-1">{children}</div>}
    </div>
  );
}

// Copies text to the clipboard. The lab builder is served over plain http,
// where navigator.clipboard is unavailable, so fall back to execCommand.
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through to the legacy path */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function CopyIdButton({ id }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      onClick={async () => { if (await copyText(id)) setCopied(true); }}
      title={copied ? 'Node ID copied' : `Copy node ID (${id})`}
      aria-label="Copy node ID"
      className="text-text-muted hover:text-text-primary transition-colors shrink-0 self-start mt-0.5"
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}

// Settings | Exits tab button (module scope: stable identity across renders).
function TabBtn({ id, tab, setTab, children }) {
  return (
    <button type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
            className={`px-1 py-2 -mb-px text-xs font-medium border-b-2 transition-colors ${tab === id
              ? 'border-brand text-text-primary' : 'border-transparent text-text-muted hover:text-text-primary'}`}>
      {children}
    </button>
  );
}

// Field controls the Menu inspector reuses (module scope, so their identities
// are stable across renders and native <select>s reconcile in place).
const MENU_CONTROLS = { NodePicker, MediaPickerField, InterpolableTextarea, TextInput, Select };

export default function PropertyPanel({
  node, errors, warnings = {}, isEntry, onUpdate, onDelete, onSetEntry, onClose, nodes = {},
  edges = [], onConnect, onDisconnect, onSelectNode,
}) {
  const { byType } = useNodeTypes();
  // Settings | Exits tabs (Zoom-like). The chosen tab stays as you click
  // from step to step, so you can walk a flow checking only its exits.
  const [tab, setTab] = useState('settings');

  if (!node) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-center p-6">
        <p className="text-xs text-text-muted">Select a node to edit its properties</p>
        <p className="text-[10px] text-text-muted mt-2 opacity-60">Click any node on the canvas</p>
      </div>
    );
  }

  const cfg        = byType[node.type] || { label: node.type, icon: '?', category: '', configSchema: [] };
  const { accent, Icon } = nodeStyle(cfg);
  const nodeErrors = errors[node.id] || [];
  // Split errors so field-scoped ones render inline at their field, and only
  // node-level (graph) errors stay in the summary block. Display-only.
  const bucketed   = bucketNodeErrors(nodeErrors);
  // Menu (Gather DTMF) has its own inspector, which also places cross-field and
  // missing-destination messages next to the Menu field they concern.
  const isMenu     = node.type === 'gather';
  const { byField: fieldErrors, node: nodeLevelErrors } = isMenu
    ? mapMenuErrors(node, bucketed.byField, bucketed.node)
    : bucketed;
  const onChange   = patch => onUpdate(node.id, patch);

  // Generic configSchema form: every node type, and the Menu inspector's
  // "Show all fields" view. Sections only group fields; order is preserved.
  const renderSchemaFields = () => {
    const schema = cfg.configSchema || [];
    const renderField = fieldDef => (
      <GenericField
        key={fieldDef.key}
        fieldDef={fieldDef}
        node={node}
        nodes={nodes}
        byType={byType}
        onChange={onChange}
        onUpdate={onUpdate}
        fieldErrors={fieldErrors[fieldDef.key]}
      />
    );
    // Group fields into sections (order within a section preserved).
    const sections = groupFields(schema);
    // Simple nodes (a single section) render flat — no pointless headers.
    if (sections.length <= 1) return schema.map(renderField);
    return sections.map(({ title, fields }) => (
      <CollapsibleSection
        key={title}
        title={title}
        defaultOpen={sectionDefaultOpen(title)}
        forceOpen={fields.some(f => fieldErrors[f.key]?.length)}
      >
        {fields.map(renderField)}
      </CollapsibleSection>
    ));
  };

  return (
    <div className="flex flex-col h-full">
      {/* Header — neutral surface with category accent */}
      <div className="px-3 py-2.5 border-b border-surface-border shrink-0 bg-surface-panel">
        <div className="flex items-center gap-2">
          <span className="flex items-center justify-center w-7 h-7 rounded-md shrink-0"
                style={{ background: `${accent}1a`, color: accent }}>
            <Icon size={15} strokeWidth={2} />
          </span>
          <div className="flex-1 min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide truncate" style={{ color: accent }}>{cfg.label}</p>
            {/* Editable nickname — shown as the node title on the canvas card */}
            <input
              value={node.nickname || ''}
              onChange={e => onChange({ nickname: e.target.value || undefined })}
              placeholder={nodeDisplayNames(nodes, byType)[node.id] || cfg.label}
              maxLength={200}
              aria-label="Node name"
              className="w-full bg-transparent text-[13px] font-semibold text-text-primary outline-none
                         border-b border-transparent focus:border-primary placeholder:text-text-muted truncate"
            />
          </div>
          {/* The internal node id is not shown as text (it means nothing to an
              administrator); it stays one click away for support and logs. */}
          <CopyIdButton id={node.id} />
          {onClose && (
            <button onClick={onClose} title="Close inspector" aria-label="Close inspector"
                    className="text-text-muted hover:text-text-primary transition-colors shrink-0 self-start">
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      {/* Settings | Exits */}
      {(() => {
        const rows = onConnect ? exitRows(node, cfg, edges) : [];
        if (!onConnect) return null;
        const open = rows.filter(r => !r.target).length;
        return (
          <div role="tablist" className="px-4 flex gap-4 border-b border-surface-border shrink-0 bg-surface-panel">
            <TabBtn id="settings" tab={tab} setTab={setTab}>Settings</TabBtn>
            <TabBtn id="exits" tab={tab} setTab={setTab}>
              Exits <span className="text-text-muted font-normal">({rows.length})</span>
              {open > 0 && rows.length > 0 && (
                <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-amber-500 align-middle"
                      title={`${open} not connected`} />
              )}
            </TabBtn>
          </div>
        );
      })()}

      {/* Node-level (graph) errors — field-scoped errors render inline below. */}
      {nodeLevelErrors.length > 0 && (
        <div className="mx-3 mt-3 px-2.5 py-2 rounded-lg bg-red-500/10 border border-red-500/20">
          {nodeLevelErrors.map((e, i) => (
            <p key={i} className="text-[10px] text-red-400">{e}</p>
          ))}
        </div>
      )}

      {/* Fields — generated from configSchema */}
      <div className="flex-1 overflow-y-auto px-4 py-3">
        {onConnect && tab === 'exits' ? (
          <ExitsTab node={node} cfg={cfg} nodes={nodes} edges={edges} byType={byType}
                    onConnect={onConnect} onDisconnect={onDisconnect} onSelectNode={onSelectNode} />
        ) : isMenu ? (
          // Menu (Gather DTMF): a purpose-built, sectioned inspector over the
          // SAME stored fields. Its "Show all fields" link renders the generic
          // form below, so no setting is ever out of reach.
          <MenuInspector
            node={node}
            nodes={nodes}
            byType={byType}
            onChange={onChange}
            fieldErrors={fieldErrors}
            warnings={warnings[node.id] || []}
            controls={MENU_CONTROLS}
            renderAllFields={renderSchemaFields}
          />
        ) : (
          <>
            {/* Optional worked example shown at the top of the panel for field-heavy
                node types (registry `panelIntro`) — a realistic end-to-end example
                so a first-time author understands the whole pattern up front. */}
            {cfg.panelIntro && (
              <div className="mb-3 px-2.5 py-2 rounded-lg bg-brand/5 border border-brand/20 text-[9px] text-brand/80 leading-relaxed whitespace-pre-wrap">
                {cfg.panelIntro}
              </div>
            )}
            {/* Generic base field: Description — cosmetic authoring note shown as the
                node's canvas subtitle (beneath its summary). Available on every node
                type; never read by the Lua/XML generator. */}
            <label className="block mb-3">
              <span className="block text-[10px] font-semibold text-text-muted mb-1 uppercase tracking-wide">Description</span>
              <textarea
                value={node.description || ''}
                onChange={e => onChange({ description: e.target.value || undefined })}
                placeholder="Optional note shown on the node (e.g. Escalate unresolved billing calls to Tier 2)"
                rows={2}
                maxLength={500}
                className="w-full bg-surface border border-surface-border rounded-lg px-2.5 py-1.5
                           text-xs text-text-primary placeholder:text-text-muted focus:outline-none
                           focus:border-brand transition-colors resize-none"
              />
            </label>
            {renderSchemaFields()}
            {cfg.footnote && (
              <div className="mb-3 px-2.5 py-2 rounded-lg bg-surface-hover border border-surface-border text-[9px] text-text-muted leading-relaxed">
                {cfg.footnote}
              </div>
            )}
          </>
        )}
      </div>

      {/* Actions */}
      <div className="px-4 py-3 border-t border-surface-border space-y-2 shrink-0">
        {isEntry && (
          <div
            title="This node executes first when a call arrives. Select another node to reassign the Start."
            className="flex items-center justify-center gap-1.5 text-[10px] font-semibold
                       text-brand bg-brand/10 border border-brand/25 rounded-lg py-1.5 cursor-default select-none"
          >
            <Star size={10} fill="currentColor" /> Start node — executes first
          </div>
        )}
        {!isEntry && (
          <button
            onClick={() => onSetEntry(node.id)}
            title="Make this node the first to execute when a call arrives"
            className="w-full flex items-center justify-center gap-1.5 text-xs py-1.5
                       rounded-lg bg-brand/10 text-brand border border-brand/20 hover:bg-brand/20 transition-colors"
          >
            <Star size={11} /> Set as Entry Node
          </button>
        )}
        <button
          onClick={async () => { if (await confirmAction({ title: 'Delete node', message: 'Delete this node? Connections to it are removed.', confirmLabel: 'Delete' })) onDelete(node.id); }}
          className="w-full flex items-center justify-center gap-1.5 text-xs py-1.5
                     rounded-lg bg-red-500/10 text-red-400 border border-red-500/20 hover:bg-red-500/20 transition-colors"
        >
          <Trash2 size={11} /> Delete Node
        </button>
      </div>
    </div>
  );
}
