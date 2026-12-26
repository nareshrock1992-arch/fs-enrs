import { useCallback, useEffect, useRef, useState } from 'react';
import { Lock, RefreshCw, WifiOff } from 'lucide-react';
import { api } from '../../api/client.js';
import { useAuthStore } from '../../store/authStore.js';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Pagination from '../../components/ui/Pagination.jsx';
import Badge from '../../components/ui/Badge.jsx';
import { confirmAction } from '../../components/ui/ConfirmDialog.jsx';
import { notify } from '../../components/ui/Toast.jsx';
import { SkeletonTable } from '../../components/ui/Skeleton.jsx';
import { Table, Th, Td, Tr, EmptyRow } from '../../components/ui/Table.jsx';
import { createLatestGuard, loadErrorMessage } from '../reports/reportState.js';
import {
  VIEWS, roleLabel, deviceText, relativeTime, exactTime, endedText, rowActions, isUnavailable,
  confirmEndOne, confirmEndAll, endOneDone, endAllDone, endErrorText, endOne, endAllOfUser, itemsOf,
} from './sessionsModel.js';

const LIMIT = 50;

// Security → Active sessions (0d). Super Admin: every tenant (the header's tenant selector narrows it,
// as on every page); tenant Admin: their own organization's users. The server enforces both.
export default function ActiveSessions() {
  const me       = useAuthStore((s) => s.user);
  const tenantId = useAuthStore((s) => s.activeTenantId);
  const tenantName = useAuthStore((s) => s.activeTenantName);
  const platform = me?.role === 'SUPER_ADMIN';

  const [view, setView]       = useState('live');
  const [search, setSearch]   = useState('');
  const [q, setQ]             = useState('');
  const [page, setPage]       = useState(1);
  const [data, setData]       = useState({ items: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState(null);     // { unavailable } | { message }
  const [busy, setBusy]       = useState(null);     // sid being ended
  const guard = useRef(createLatestGuard()).current;

  // Search waits for a short pause in typing.
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const load = useCallback(async (pg) => {
    const token = guard.next();
    setLoading(true);
    setPage(pg);
    try {
      const r = await api.security.sessions({ status: view, q: q || undefined, limit: LIMIT, offset: (pg - 1) * LIMIT });
      if (guard.isCurrent(token)) {
        setData({ items: itemsOf(r), total: Number(r?.total) || 0 });
        setError(null);
      }
    } catch (e) {
      if (guard.isCurrent(token)) {
        setData({ items: [], total: 0 });
        setError(isUnavailable(e) ? { unavailable: true } : { message: loadErrorMessage(e) });
      }
    } finally {
      if (guard.isCurrent(token)) setLoading(false);
    }
  }, [view, q, tenantId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load(1); }, [load]);

  async function run(s, kind) {
    const ask = kind === 'all' ? confirmEndAll(s) : confirmEndOne(s);
    if (!(await confirmAction({ ...ask, variant: 'danger' }))) return;
    setBusy(s.sid);
    try {
      if (kind === 'all') {
        const r = await endAllOfUser(api, s);
        notify(endAllDone(s, r?.ended), 'success');
      } else {
        await endOne(api, s);
        notify(endOneDone(s), 'success');
      }
    } catch (e) {
      notify(endErrorText(e), [404, 409].includes(e?.status) ? 'warning' : 'error');
    } finally {
      setBusy(null);
      load(page);
    }
  }

  const cols = platform ? 10 : 9;
  const live = view === 'live';
  const empty = q
    ? 'No sessions match this search.'
    : live ? 'Nobody is signed in right now.' : 'No sessions have ended in the last 90 days.';

  return (
    <div className="space-y-6">
      <PageHeader
        title="Active sessions"
        icon={Lock}
        description={platform
          ? "Who is signed in, on which device, across all organizations. End a session to sign that device out at once. Times are shown in your browser's time zone."
          : "Who in your organization is signed in, and on which device. End a session to sign that device out at once. Times are shown in your browser's time zone."}
      >
        <button type="button" className="btn-secondary btn-sm" onClick={() => load(page)} disabled={loading}>
          <RefreshCw size={13} aria-hidden="true" /> Refresh
        </button>
      </PageHeader>

      <div className="filter-bar" role="search" aria-label="Filter sessions">
        <div className="tab-bar" role="group" aria-label="Which sessions">
          {VIEWS.map((v) => (
            <button key={v.id} type="button" aria-pressed={view === v.id}
                    className={`tab-item ${view === v.id ? 'active' : ''}`} onClick={() => setView(v.id)}>
              {v.label}
            </button>
          ))}
        </div>
        <div className="flex flex-col gap-1">
          <label className="label" htmlFor="sessions-q">User</label>
          <input id="sessions-q" type="search" className="input-sm w-56" placeholder="Name or e-mail"
                 value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        {platform && (
          <p className="self-center text-xs text-text-muted">
            Organization: <span className="text-text-secondary">{tenantName || 'All organizations'}</span>
            {' '}(change it with the tenant selector at the top)
          </p>
        )}
        <p className="ml-auto self-center text-xs text-text-muted" aria-live="polite">
          {loading ? 'Loading…' : error ? '' : `${data.total.toLocaleString()} session${data.total === 1 ? '' : 's'}`}
        </p>
      </div>

      {error?.unavailable ? (
        <div className="card flex flex-wrap items-center gap-3 text-sm text-text-secondary" role="status">
          <WifiOff size={15} className="text-warning shrink-0" aria-hidden="true" />
          <span className="flex-1 min-w-0">
            Service temporarily unavailable. Sessions cannot be checked right now; nobody is signed out. Try again in a moment.
          </span>
          <button type="button" className="btn-secondary btn-sm" onClick={() => load(page)}>Try again</button>
        </div>
      ) : error ? (
        <div className="card border-danger/40 text-sm text-danger" role="alert">
          The sessions could not be loaded: {error.message}
          <button type="button" className="btn-secondary btn-sm ml-3" onClick={() => load(page)}>Try again</button>
        </div>
      ) : loading && data.items.length === 0 ? (
        <SkeletonTable rows={6} cols={cols} />
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>User</Th><Th>Role</Th>{platform && <Th>Organization</Th>}<Th>Session</Th><Th>Device</Th>
              <Th>IP address</Th><Th>Signed in</Th><Th>Last activity</Th><Th>Status</Th>
              <Th><span className="sr-only">Actions</span></Th>
            </tr>
          </thead>
          <tbody>
            {data.items.length === 0 ? <EmptyRow cols={cols} message={empty} /> : data.items.map((s) => (
              <SessionRow key={s.sid} s={s} me={me} platform={platform} busy={busy === s.sid} disabled={!!busy}
                          onEnd={() => run(s, 'one')} onEndAll={() => run(s, 'all')} />
            ))}
          </tbody>
        </Table>
      )}
      <Pagination page={page} totalPages={Math.max(1, Math.ceil(data.total / LIMIT))} onPage={load}
                  total={data.total} limit={LIMIT} disabled={loading} />
    </div>
  );
}

export function SessionRow({ s, me, platform, busy = false, disabled = false, onEnd, onEndAll }) {
  const a = rowActions(s, me);
  return (
    <Tr>
      <Td className="text-xs">
        <span className="block font-medium text-text-primary">{s.user?.fullName || s.user?.email || '—'}</span>
        {s.user?.fullName && <span className="block text-text-muted">{s.user.email}</span>}
      </Td>
      <Td className="text-xs whitespace-nowrap">{roleLabel(s.user?.role)}</Td>
      {platform && <Td className="text-xs text-text-secondary">{s.tenant?.name || 'Platform'}</Td>}
      <Td className="text-xs font-mono text-text-muted whitespace-nowrap" title={s.sid}>{s.sidShort || String(s.sid || '').slice(0, 8)}</Td>
      <Td className="text-xs whitespace-nowrap">{deviceText(s)}</Td>
      <Td className="text-xs font-mono whitespace-nowrap">{s.ip || '—'}</Td>
      <Td className="text-xs text-text-muted whitespace-nowrap tabular-nums" title={exactTime(s.createdAt)}>{relativeTime(s.createdAt)}</Td>
      <Td className="text-xs text-text-muted whitespace-nowrap tabular-nums" title={exactTime(s.lastActiveAt)}>{relativeTime(s.lastActiveAt)}</Td>
      <Td className="text-xs">
        {s.status === 'live'
          ? <span className="flex items-center gap-1.5 whitespace-nowrap"><Badge variant="success">Signed in</Badge>{a.thisDevice && <Badge variant="brand">This device</Badge>}</span>
          : <span className="text-text-secondary" title={exactTime(s.endedAt)}>{endedText(s, me?.id)}</span>}
      </Td>
      <Td className="text-xs text-right whitespace-nowrap">
        {a.thisDevice ? (
          <span className="text-text-muted">To end it, sign out</span>
        ) : (
          <span className="inline-flex gap-1">
            {a.endOne && (
              <button type="button" className="btn-ghost btn-sm text-danger" onClick={onEnd} disabled={disabled}
                      aria-label={`End this session of ${s.user?.fullName || s.user?.email || 'this user'}`}>
                {busy ? 'Ending…' : 'End session'}
              </button>
            )}
            {a.endAll && (
              <button type="button" className="btn-ghost btn-sm" onClick={onEndAll} disabled={disabled}
                      aria-label={`End all sessions of ${s.user?.fullName || s.user?.email || 'this user'}`}>
                End all
              </button>
            )}
          </span>
        )}
      </Td>
    </Tr>
  );
}
