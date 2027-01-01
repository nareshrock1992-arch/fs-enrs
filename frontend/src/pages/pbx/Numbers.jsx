import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Hash, Search, Workflow, Megaphone, Siren, Lock, RefreshCw, Info, AlertTriangle, Plus, Pencil, Power, Trash2 } from 'lucide-react';
import { api } from '../../api/client.js';
import { useAuthStore } from '../../store/authStore.js';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Drawer from '../../components/ui/Drawer.jsx';
import ConfirmDialog from '../../components/ui/ConfirmDialog.jsx';
import NumberForm from './NumberForm.jsx';
import { editState, recordFor } from './numberFormModel.js';
import { historyLines } from './numberHistoryModel.js';
import { SkeletonTable } from '../../components/ui/Skeleton.jsx';
import { Table, Th, Td, Tr, EmptyRow } from '../../components/ui/Table.jsx';
import { createLatestGuard, loadErrorMessage } from '../reports/reportState.js';
import {
  destinationFilters, filterNumbers, callsGoTo, managedByText, statusPill, tenantText, scanNotice,
  numberInputError, verdictView, testErrorText, itemsOf, footerText,
} from './numbersModel.js';

const KIND_ICON = { IVR: Workflow, ENS: Megaphone, ERS: Siren, REJOIN: Siren, OPEN_ACCESS: Siren, SERVER: Lock };

// Telephony & routing → Numbers (PBX REL-1; numbers can be added and changed since Number Management increment 1). Every number the platform answers and where it sends its
// calls; Super Admin also sees numbers set up directly on the server (read-only). "Test a number" explains one
// number step by step. Adding or changing numbers comes later (REL-2).
export default function Numbers() {
  const me         = useAuthStore((s) => s.user);
  const tenantId   = useAuthStore((s) => s.activeTenantId);
  const tenantName = useAuthStore((s) => s.activeTenantName);
  const platform   = me?.role === 'SUPER_ADMIN';

  const [data, setData]       = useState({ items: [], serverScan: null, truncated: false });
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState(null);
  const [search, setSearch]   = useState('');
  const [kind, setKind]       = useState('');
  const [testing, setTesting] = useState(null);   // null = panel closed; string = number to prefill
  const [editing, setEditing] = useState(null);   // null = closed; { item } (null item = add)
  const [note, setNote]       = useState(null);   // shown above the test result right after a change
  const [removing, setRemoving] = useState(null); // item waiting for "Remove?" confirmation
  const [actionError, setActionError] = useState(null);
  const [acting, setActing]   = useState(false);
  const [tested, setTested]   = useState(null);   // the number the panel last tested (the actions act on it)
  const [focusId, setFocusId] = useState(null);   // the row the admin clicked, to tell same-number records apart
  const guard = useRef(createLatestGuard()).current;
  const closes = useRef(0);                       // counts panel closes: a reload that ends after a close does not reopen it
  const who = { role: me?.role, tenantSelected: !platform || Boolean(tenantId) };
  const addState = editState(who);
  // The platform record behind the number just tested (only numbers the platform manages can be changed).
  const current = testing !== null ? recordFor(data.items, tested, focusId) : null;
  const openTest = (n, item = null) => { setNote(null); setActionError(null); setFocusId(item?.id ?? null); setTesting(n); };
  const closeTest = () => { closes.current += 1; setTesting(null); setNote(null); setActionError(null); setTested(null); };

  const load = useCallback(async () => {
    const token = guard.next();
    setLoading(true);
    try {
      const r = await api.pbx.numbers();
      if (guard.isCurrent(token)) { setData({ items: itemsOf(r), serverScan: r?.serverScan ?? null, truncated: Boolean(r?.truncated) }); setError(null); }
    } catch (e) {
      if (guard.isCurrent(token)) { setData({ items: [], serverScan: null }); setError(e?.message ? loadErrorMessage(e) : 'Please try again.'); }
    } finally {
      if (guard.isCurrent(token)) setLoading(false);
    }
  }, [tenantId]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new tenant: drop the previous tenant's rows at once, so they never show under the new tenant's note.
  useEffect(() => { setData({ items: [], serverScan: null }); setError(null); load(); }, [load]);

  // After any change: reload the list and test the number again, so the admin sees where calls go now.
  async function afterChange(number, text, { reopen = false, closedBefore = closes.current } = {}) {
    await load();
    if (!reopen && closes.current !== closedBefore) return;     // closed while reloading: stay closed
    setNote(text);
    setTesting(null);
    setTimeout(() => setTesting(number), 0);
  }
  async function toggle(item) {
    const closedBefore = closes.current;           // a close while saving must not reopen the panel
    setActing(true); setActionError(null);
    try {
      await api.services.update(item.id, { is_active: item.status === 'inactive' });
      await afterChange(item.number, item.status === 'inactive' ? `${item.number} is switched on.` : `${item.number} is switched off.`, { closedBefore });
    } catch { setActionError('The change could not be saved. Please try again.'); } finally { setActing(false); }
  }
  async function remove() {
    const item = removing;
    setActing(true); setActionError(null);
    try {
      await api.services.remove(item.id);
      setRemoving(null); setTesting(null); setNote(null);
      await load();
    } catch { setActionError('The number could not be removed. Please try again.'); setRemoving(null); } finally { setActing(false); }
  }

  return (
    <>
    <div className="space-y-5">
      <div>
        <p className="text-xs text-text-muted mb-1">Telephony &amp; routing</p>
        <PageHeader
          title="Numbers"
          icon={Hash}
          description="Every phone number your organisation has, and where each one sends its calls."
        >
          <button type="button" className="btn-secondary btn-sm" onClick={load} disabled={loading}>
            <RefreshCw size={13} aria-hidden="true" /> Refresh
          </button>
          <button type="button" className="btn-secondary btn-sm" onClick={() => openTest('')}>
            <Search size={13} aria-hidden="true" /> Test a number
          </button>
          <button type="button" className="btn-primary btn-sm" onClick={() => setEditing({ item: null })}
                  disabled={!addState.can} title={addState.why || undefined}>
            <Plus size={13} aria-hidden="true" /> Add number
          </button>
        </PageHeader>
        {!addState.can && addState.why && <p className="text-xs text-text-muted mt-1">{addState.why}</p>}
      </div>

      <NumbersBody
        platform={platform} tenantName={tenantName} items={data.items} serverScan={data.serverScan} truncated={data.truncated}
        loading={loading} error={error} search={search} kind={kind}
        onSearch={setSearch} onKind={setKind} onRetry={load} onTest={openTest} testing={testing}
      />
    </div>
    {/* Outside the spaced column: space-y would push the fixed panel and its backdrop down. */}
    <TestNumberPanel open={testing !== null} initial={testing ?? ''} onClose={closeTest} onTested={setTested}
      note={note} error={actionError}
      actions={current ? (
        <NumberActions item={current} state={editState(who, current)} busy={acting}
          onEdit={() => setEditing({ item: current })} onToggle={() => toggle(current)} onRemove={() => setRemoving(current)} />
      ) : null}
      footer={current && editState(who, current).can ? <NumberHistory key={current.id} id={current.id} version={data.items} /> : null} />
    <NumberForm open={editing !== null} item={editing?.item ?? null} onClose={() => setEditing(null)}
      onSaved={(n) => { const was = editing?.item; setEditing(null); afterChange(n, was ? `Saved. This is where calls to ${n} go now.` : `${n} is added. This is where its calls go now.`, { reopen: true }); }} />
    <ConfirmDialog open={removing !== null} title={removing ? `Remove ${removing.number}?` : ''}
      message="The number is taken off the platform. Calls to it stop reaching its destination once the phone system is updated (for an IVR: after the next deploy)."
      confirmLabel="Remove" loading={acting} loadingLabel="Removing…" onConfirm={remove} onCancel={() => setRemoving(null)} />
    </>
  );
}

// The page below the header: notes, filters and the table. Pure (props only), so every state can be tested.
export function NumbersBody({
  platform, tenantName, items = [], serverScan = null, truncated = false, loading = false, error = null, search = '', kind = '',
  onSearch = () => {}, onKind = () => {}, onRetry = () => {}, onTest = () => {}, testing = null,
}) {
  const rows = filterNumbers(items, { search, kind });
  const notice = scanNotice(serverScan);
  const cols = platform ? 6 : 5;
  const footer = !error && !loading ? footerText({ serverScan, truncated }) : '';
  return (
    <>
      {platform && (
        <Note tone="info" title={tenantName ? `You see ${tenantName}` : 'You see all tenants'}>
          {tenantName
            ? 'Change the tenant with the selector at the top. Numbers found on the server belong to no tenant yet and are always shown.'
            : 'A tenant administrator only ever sees their own numbers. Numbers found on the server are read-only here.'}
        </Note>
      )}
      {notice && <Note tone={notice.tone} title={notice.title}>{notice.text}</Note>}

      <div className="card p-0 overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-surface-border" role="search" aria-label="Filter numbers">
          <input type="search" className="input-sm w-60" placeholder="Search number or label" aria-label="Search number or label"
                 value={search} onChange={(e) => onSearch(e.target.value)} />
          <select className="input-sm w-auto" aria-label="Destination" value={kind} onChange={(e) => onKind(e.target.value)}>
            {destinationFilters(platform).map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
          </select>
          <p className="ml-auto text-xs text-text-muted" aria-live="polite">
            {loading ? 'Loading…' : error ? '' : `${rows.length} number${rows.length === 1 ? '' : 's'}`}
          </p>
        </div>

        {error ? (
          <div className="p-4 text-sm text-danger" role="alert">
            The numbers could not be loaded: {error}
            <button type="button" className="btn-secondary btn-sm ml-3" onClick={onRetry}>Try again</button>
          </div>
        ) : loading && items.length === 0 ? (
          <div className="p-4"><SkeletonTable rows={5} cols={cols} /></div>
        ) : (
          <Table className="rounded-none border-0">
            <thead>
              <tr>
                <Th>Number</Th><Th>Label</Th>{platform && <Th>Tenant</Th>}<Th>Calls go to</Th><Th>Managed by</Th><Th>Status</Th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <EmptyRow cols={cols} message={items.length
                  ? 'No numbers match this search.'
                  : 'No numbers are set up yet. Use Add number to add one.'} />
              ) : rows.map((i) => (
                <NumberRow key={i.id} item={i} platform={platform} selected={testing === i.number} onTest={() => onTest(i.number, i)} />
              ))}
            </tbody>
          </Table>
        )}
      </div>
      {footer && <p className="text-xs text-text-muted">{footer}</p>}
    </>
  );
}

export function NumberRow({ item, platform, onTest, selected = false }) {
  const Icon = KIND_ICON[item.destination?.kind] || Hash;
  const pill = statusPill(item);
  return (
    <Tr onClick={onTest} selected={selected} label={`Test ${item.number}`}>
      <Td className="font-mono tabular-nums whitespace-nowrap">{item.number}</Td>
      <Td>{item.label || <span className="text-text-muted">—</span>}</Td>
      {platform && <Td className={item.managedBy === 'server' ? 'text-text-muted' : ''}>{tenantText(item)}</Td>}
      <Td>
        <span className="inline-flex items-center gap-1.5 rounded-md border border-surface-border px-2 py-0.5 text-xs whitespace-nowrap">
          <Icon size={12} aria-hidden="true" className="text-text-muted shrink-0" />
          {callsGoTo(item)}
        </span>
      </Td>
      <Td className="whitespace-nowrap">{managedByText(item)}</Td>
      <Td><Badge variant={pill.variant}>{pill.label}</Badge></Td>
    </Tr>
  );
}

function Note({ tone = 'info', title, children }) {
  const cls = {
    info: 'border-blue-500/30 bg-blue-500/5',
    warning: 'border-yellow-500/40 bg-yellow-500/5',
  }[tone] || 'border-surface-border';
  const Icon = tone === 'warning' ? AlertTriangle : Info;
  return (
    <div className={`rounded-lg border px-4 py-3 text-sm flex gap-2.5 ${cls}`} role="status">
      <Icon size={15} aria-hidden="true" className={tone === 'warning' ? 'text-warning shrink-0 mt-0.5' : 'text-brand shrink-0 mt-0.5'} />
      <div className="min-w-0">
        <p className="font-semibold text-text-primary">{title}</p>
        <p className="text-text-secondary text-xs mt-0.5">{children}</p>
      </div>
    </div>
  );
}

// "Test a number": where does this number go, and why? Asks the server, which reads the platform's setup and (read
// only) the phone system's call rules.
/** The last changes of one number (admins only: the history comes from the Audit log). Reloads after every change. */
function NumberHistory({ id, version }) {
  const [state, setState] = useState({ loading: true, entries: [], failed: false });
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    api.audit.list({ entity_type: 'emergency_number', entity_id: id, limit: 5 })
      .then((r) => live && setState({ loading: false, entries: r.entries || [], failed: false }))
      .catch(() => live && setState({ loading: false, entries: [], failed: true }));
    return () => { live = false; };
  }, [id, version]);
  return <NumberHistoryList {...state} />;
}

/** The history list itself: pure (props only). */
export function NumberHistoryList({ loading = false, entries = [], failed = false }) {
  const lines = historyLines(entries);
  return (
    <section aria-labelledby="number-history-title">
      <h3 id="number-history-title" className="text-xs font-medium text-text-muted mb-1">Recent changes</h3>
      {failed ? <p className="text-xs text-text-muted">The history could not be loaded.</p>
        : loading && !lines.length ? <p className="text-xs text-text-muted">Loading…</p>
        : !lines.length ? <p className="text-xs text-text-muted">No changes recorded yet.</p>
        : (
          <ul className="space-y-1">
            {lines.map((l) => (
              <li key={l.id} className="text-xs text-text-secondary">
                <span className="text-text-muted">{new Date(l.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · {l.who}</span>
                <span className="block">{l.text}</span>
              </li>
            ))}
          </ul>
        )}
      <p className="text-xs text-text-muted mt-2">Older changes are on the <Link className="text-brand hover:underline" to="/audit">Audit log</Link> page.</p>
    </section>
  );
}

/** Edit / switch on-off / remove for the number shown in the test panel. */
export function NumberActions({ item, state, busy = false, onEdit, onToggle, onRemove }) {
  if (!state.can) return <p className="text-xs text-text-muted">{state.why}</p>;
  const off = item.status === 'inactive';
  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" className="btn-secondary btn-sm" onClick={onEdit} disabled={busy}><Pencil size={13} aria-hidden="true" /> Edit</button>
      <button type="button" className="btn-secondary btn-sm" onClick={onToggle} disabled={busy}>
        <Power size={13} aria-hidden="true" /> {off ? 'Switch on' : 'Switch off'}
      </button>
      <button type="button" className="btn-secondary btn-sm text-danger" onClick={onRemove} disabled={busy}><Trash2 size={13} aria-hidden="true" /> Remove</button>
    </div>
  );
}

export function TestNumberPanel({ open, initial = '', onClose, onTested = () => {}, actions = null, footer = null, note = null, error: actionError = null }) {
  const [value, setValue]   = useState(initial);
  const [result, setResult] = useState(null);
  const [error, setError]   = useState(null);
  const [busy, setBusy]     = useState(false);
  const guard = useRef(createLatestGuard()).current;
  const inputRef = useRef(null);

  // Opening from a row tests that number at once; opening from the button starts empty.
  useEffect(() => {
    guard.next();            // any answer still on its way belongs to the previous opening: ignore it
    setBusy(false);
    if (!open) return;
    setValue(initial);
    setResult(null);
    setError(null);
    if (initial) run(initial);
    else setTimeout(() => inputRef.current?.focus(), 0);   // opened empty: ready to type
  }, [open, initial]); // eslint-disable-line react-hooks/exhaustive-deps

  async function run(v) {
    const bad = numberInputError(v);
    // The actions still follow the typed number: a registry number may hold letters that Test cannot check.
    onTested(String(v).replace(/\s+/g, '') || null);
    if (bad) { guard.next(); setBusy(false); setError(bad); setResult(null); return; }
    const token = guard.next();
    setBusy(true);
    setError(null);
    try {
      const r = await api.pbx.explain(v);
      if (guard.isCurrent(token)) setResult(r);
    } catch (e) {
      if (guard.isCurrent(token)) { setResult(null); setError(testErrorText(e)); }
    } finally {
      if (guard.isCurrent(token)) setBusy(false);
    }
  }

  return (
    <Drawer open={open} onClose={onClose} title="Test a number" subtitle="Where does this number go, and why?" size="md">
      <form className="px-5 py-4 space-y-2 border-b border-surface-border" onSubmit={(e) => { e.preventDefault(); run(value); }}>
        <label className="label" htmlFor="test-number">Number</label>
        <div className="flex gap-2">
          <input id="test-number" ref={inputRef} className="input flex-1 font-mono" inputMode="tel" autoComplete="off" placeholder="e.g. 1222 or +966 11 410 2000"
                 value={value} onChange={(e) => setValue(e.target.value)} />
          <button type="submit" className="btn-primary" disabled={busy}>{busy ? 'Testing…' : 'Test'}</button>
        </div>
        <p className="text-xs text-text-muted">Nothing is dialled and nothing is changed: the platform only reads its own setup and the phone system&apos;s rules.</p>
      </form>
      {actions && <div className="px-5 py-3 border-b border-surface-border">{actions}</div>}
      <div className="px-5 py-4" aria-live="polite">
        {note && <p className="text-sm text-success mb-3">{note}</p>}
        {actionError && <p className="text-sm text-danger mb-3" role="alert">{actionError}</p>}
        {error && <p className="text-sm text-danger" role="alert">{error}</p>}
        {result && <TestResult result={result} />}
      </div>
      {footer && <div className="px-5 py-4 border-t border-surface-border">{footer}</div>}
    </Drawer>
  );
}

export function TestResult({ result }) {
  const v = verdictView(result);
  return (
    <div className="space-y-4">
      <div>
        <Badge variant={v.tone}>{v.label}</Badge>
        <p className="mt-2 text-sm font-semibold text-text-primary">{result.summary}</p>
      </div>
      {result.steps?.length > 0 && (
        <ol className="space-y-2.5">
          {result.steps.map((s, i) => (
            <li key={i} className="flex gap-3 text-sm text-text-secondary">
              <span className="w-5 h-5 shrink-0 rounded-full bg-surface-raised border border-surface-border text-xs flex items-center justify-center tabular-nums text-text-primary">{i + 1}</span>
              <span className="min-w-0 pt-0.5">{s.text}</span>
            </li>
          ))}
        </ol>
      )}
      {result.notices?.length > 0 && (
        <ul className="space-y-2">
          {result.notices.map((n, i) => (
            <li key={i} className="rounded-md border border-yellow-500/40 bg-yellow-500/5 px-3 py-2 text-xs text-text-secondary">{n}</li>
          ))}
        </ul>
      )}
      {result.checkedAt && (
        <p className="text-xs text-text-muted">Phone system checked {new Date(result.checkedAt).toLocaleTimeString()}.</p>
      )}
    </div>
  );
}
