import { useCallback, useEffect, useRef, useState } from 'react';
import { Hash, Search, Workflow, Megaphone, Siren, Lock, RefreshCw, Info, AlertTriangle } from 'lucide-react';
import { api } from '../../api/client.js';
import { useAuthStore } from '../../store/authStore.js';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Drawer from '../../components/ui/Drawer.jsx';
import { SkeletonTable } from '../../components/ui/Skeleton.jsx';
import { Table, Th, Td, Tr, EmptyRow } from '../../components/ui/Table.jsx';
import { createLatestGuard, loadErrorMessage } from '../reports/reportState.js';
import {
  destinationFilters, filterNumbers, callsGoTo, managedByText, statusPill, tenantText, scanNotice,
  numberInputError, verdictView, testErrorText, itemsOf, footerText,
} from './numbersModel.js';

const KIND_ICON = { IVR: Workflow, ENS: Megaphone, ERS: Siren, REJOIN: Siren, OPEN_ACCESS: Siren, SERVER: Lock };

// Telephony & routing → Numbers (PBX REL-1, read-only). Every number the platform answers and where it sends its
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
  const guard = useRef(createLatestGuard()).current;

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
          <button type="button" className="btn-primary btn-sm" onClick={() => setTesting('')}>
            <Search size={13} aria-hidden="true" /> Test a number
          </button>
        </PageHeader>
      </div>

      <NumbersBody
        platform={platform} tenantName={tenantName} items={data.items} serverScan={data.serverScan} truncated={data.truncated}
        loading={loading} error={error} search={search} kind={kind}
        onSearch={setSearch} onKind={setKind} onRetry={load} onTest={(n) => setTesting(n)} testing={testing}
      />
    </div>
    {/* Outside the spaced column: space-y would push the fixed panel and its backdrop down. */}
    <TestNumberPanel open={testing !== null} initial={testing ?? ''} onClose={() => setTesting(null)} />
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
                  : 'No numbers are set up yet. Numbers are added in the Service Registry.'} />
              ) : rows.map((i) => (
                <NumberRow key={i.id} item={i} platform={platform} selected={testing === i.number} onTest={() => onTest(i.number)} />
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
export function TestNumberPanel({ open, initial = '', onClose }) {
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
      <div className="px-5 py-4" aria-live="polite">
        {error && <p className="text-sm text-danger" role="alert">{error}</p>}
        {result && <TestResult result={result} />}
      </div>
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
