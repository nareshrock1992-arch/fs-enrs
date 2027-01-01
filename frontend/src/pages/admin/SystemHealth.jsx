import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Download } from 'lucide-react';
import { api } from '../../api/client.js';
import PageHeader from '../../components/ui/PageHeader.jsx';
// fs-enrs only (not in the fs-cc copy): PBX REL-1 slice 2 phone system section, loaded from fs-enrs itself.
import { PhoneSystemSection } from '../pbx/PhoneSystemStatus.jsx';

// OPS-10 — System health (admins only). Read-only: it shows what the server
// checks; nothing on this page changes anything. The same page is shown in the
// fs-enrs admin portal (it asks fs-cc for these results).
// fs-enrs copy of fs-cc frontend/src/pages/SystemHealth.jsx (same layout and words;
// colour classes mapped to the fs-enrs theme). Keep the two in step.
// Design: FS-ENGINEERING/feature-briefs/ops10-system-health-mockup.html

const REFRESH_MS = 10_000;
const GROUPS = [
  { id: 'calls', title: 'Calls and phones', hint: 'FreeSWITCH' },
  { id: 'services', title: 'Services' },
  { id: 'data', title: 'Data and storage' },
  { id: 'setup', title: 'Setup checks' },
];
const DOT = { ok: 'bg-status-success', warn: 'bg-status-warning', bad: 'bg-status-danger', off: 'bg-text-muted' };
const FIX = { warn: 'text-status-warning', bad: 'text-status-danger' };

const GB = 1024 ** 3;
const gb = (b) => (b == null ? '?' : `${Math.round((b / GB) * 10) / 10} GB`);
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
export function uptimeText(sec) {
  if (sec == null) return '';
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d} day${d === 1 ? '' : 's'}${h ? ` ${h} h` : ''}`;
  if (h) return `${h} h ${m} min`;
  return `${m} min`;
}
/** Plain words for a failed load; the server answers 503 FSCC_UNAVAILABLE when fs-cc cannot be reached. */
export function loadErrorText(e) {
  if (e?.data?.error === 'FSCC_UNAVAILABLE') {
    const why = { not_configured: 'the link to it is not set up (FSCC_BASE_URL and FSCC_INTERNAL_API_KEY)', timeout: 'it did not answer in time', network: 'it could not be reached' }[e.data.reason] || 'it answered with an error';
    return `The contact center server runs these checks, and ${why}.`;
  }
  return e?.message || 'Could not load system health.';
}

export function bannerText(summary, checks = []) {
  const bad = summary?.bad || 0, warn = summary?.warn || 0;
  const callsDown = checks.some((c) => c.id === 'fs-running' && c.status === 'bad');
  if (bad) return { tone: 'bad', title: `${bad} problem${bad === 1 ? '' : 's'}${warn ? ` and ${warn} warning${warn === 1 ? '' : 's'}` : ''}`, sub: callsDown ? 'Calls may not be working. Start with the red rows.' : 'Start with the red rows.' };
  if (warn) return { tone: 'warn', title: `${warn} thing${warn === 1 ? '' : 's'} need${warn === 1 ? 's' : ''} attention`, sub: 'Calls are working. Nothing is down.' };
  return { tone: 'ok', title: 'Everything looks fine', sub: 'All checks passed.' };
}

function Bar({ value, tone, label }) {
  const color = value >= 90 ? 'bg-status-danger' : value >= 80 ? 'bg-status-warning' : tone || 'bg-status-success';
  return (
    <div className="h-1.5 rounded-full bg-surface-hover overflow-hidden" role="meter" aria-label={label} aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
      <div className={`h-full ${color}`} style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />
    </div>
  );
}

function Metric({ label, value, children }) {
  return (
    <div className="p-3 sm:p-4 min-w-0">
      <div className="text-xs text-text-muted">{label}</div>
      {value != null && <div className="text-lg font-semibold text-text-primary my-0.5 truncate">{value}</div>}
      {children}
    </div>
  );
}

function ServerCard({ server, fs, checks }) {
  if (!server) return null;
  const memP = pct(server.memory.used, server.memory.total);
  const disks = server.disks.filter((d) => !d.missing && (d.sameAs || d.total > 0));
  const svc = checks.filter((c) => c.group === 'services' && c.status !== 'off');
  const svcUp = svc.filter((c) => c.status === 'ok').length;
  return (
    <section className="card mb-4" aria-label="Server">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 py-2.5 border-b border-surface-border">
        <h2 className="text-sm font-semibold text-text-primary">Server</h2>
        <span className="text-xs text-text-muted">{server.hostname} · up {uptimeText(server.uptimeSec)} · updates every 10 s</span>
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-[1fr_1fr_1.6fr_1fr] divide-x divide-surface-border/60">
        <Metric label={`Processor (${server.cores} cores)`} value={server.cpuPercent == null ? '?' : `${server.cpuPercent}%`}>
          {server.cpuPercent != null && <Bar value={server.cpuPercent} label="Processor" />}
          <div className="text-xs text-text-secondary mt-1">Load {server.load.join(' · ')}</div>
        </Metric>
        <Metric label="Memory" value={`${gb(server.memory.used)} of ${gb(server.memory.total)}`}>
          <Bar value={memP} label="Memory" />
          <div className="text-xs text-text-secondary mt-1">{memP}% used</div>
        </Metric>
        <Metric label="Disk">
          <div className="space-y-1.5 mt-1">
            {disks.map((d) => {
              const used = d.sameAs ? null : pct(d.total - d.free, d.total);
              return (
                <div key={d.label} className="grid grid-cols-[6.5rem_1fr_auto] items-center gap-2 text-xs text-text-secondary">
                  <span className="truncate" title={d.path}>{d.label}</span>
                  {d.sameAs ? <span className="col-span-2 text-text-muted">same disk as {d.sameAs}</span> : (
                    <><Bar value={used} label={`Disk ${d.label}`} /><span>{used}% · {gb(d.free)} free</span></>
                  )}
                </div>
              );
            })}
          </div>
        </Metric>
        <Metric label="Network" value={server.network ? `In ${server.network.inMbps} · Out ${server.network.outMbps} Mbit/s` : 'Not available'}>
          <div className="text-xs text-text-secondary">Mostly call audio</div>
        </Metric>
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 divide-x divide-surface-border/60 border-t border-surface-border/60">
        <Metric label="FreeSWITCH service">
          <div className={`text-sm font-semibold ${fs?.connected ? 'text-status-success' : 'text-status-danger'}`}>● {fs?.connected ? 'Running' : 'Not connected'}</div>
          {fs?.connected && <div className="text-xs text-text-secondary">{fs.version ? `${fs.version} · ` : ''}up {uptimeText(fs.uptimeSec)}</div>}
        </Metric>
        <Metric label="Calls now">
          <div className="text-sm font-semibold text-text-primary">{fs?.calls != null ? `${fs.calls} call${fs.calls === 1 ? '' : 's'}` : '?'}</div>
          {fs?.maxCalls != null && <div className="text-xs text-text-secondary">Limit {fs.maxCalls} · peak {fs.peak}</div>}
        </Metric>
        <Metric label="FreeSWITCH load">
          <div className="text-sm font-semibold text-text-primary">{fs?.idleCpu != null ? `Processor idle now ${Math.round(fs.idleCpu)}%` : '?'}</div>
          {fs?.callsPerSec != null && <div className="text-xs text-text-secondary">New calls per second: {fs.callsPerSec}</div>}
        </Metric>
        <Metric label="Services">
          <div className={`text-sm font-semibold ${svcUp === svc.length ? 'text-status-success' : 'text-status-danger'}`}>● {svcUp} of {svc.length} running</div>
          <div className="text-xs text-text-secondary">{svc.map((c) => c.title).join(', ')}</div>
        </Metric>
      </div>
    </section>
  );
}

function CheckRow({ c }) {
  return (
    <li className="grid grid-cols-[14px_1fr] gap-2.5 px-4 py-2.5 border-b border-surface-hover last:border-0">
      <span className={`mt-1.5 h-2 w-2 rounded-full ${DOT[c.status]}`} aria-label={c.status} />
      <div className="min-w-0">
        <div className="text-sm font-semibold text-text-primary">
          {c.title}
          {c.badge && <span className="ml-2 text-[11px] font-normal text-text-muted bg-surface-hover rounded px-1.5">{c.badge}</span>}
        </div>
        <div className={`text-sm ${c.status === 'off' ? 'text-text-muted' : 'text-text-secondary'}`}>{c.text}</div>
        {c.fix && <div className={`text-sm mt-0.5 ${FIX[c.status] || 'text-text-secondary'}`}>{c.fix}</div>}
      </div>
    </li>
  );
}

/**
 * The page. `load(fresh)` returns the system-health JSON; injected so tests (and the
 * fs-enrs copy) can supply their own.
 */
// Defined once, outside the component: a new function on every render would restart
// the refresh effect on every render (endless requests).
const defaultLoad = (fresh) => api.systemHealth(fresh);

export default function SystemHealth({ load = defaultLoad }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [phoneTick, setPhoneTick] = useState(0);   // fs-enrs only: "Check again" also refreshes the Phone system section
  const alive = useRef(true);

  const refresh = useCallback(async (fresh = false) => {
    setBusy(true);
    try { const d = await load(fresh); if (alive.current) { setData(d); setError(null); } }
    catch (e) { if (alive.current) setError(loadErrorText(e)); }
    finally { if (alive.current) setBusy(false); }
  }, [load]);

  useEffect(() => {
    alive.current = true;
    refresh();
    const t = setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
    // Back on the tab after a while: refresh at once instead of showing old numbers.
    const onVisible = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { alive.current = false; clearInterval(t); document.removeEventListener('visibilitychange', onVisible); };
  }, [refresh]);

  const download = () => {
    if (!data) return;
    const blob = new Blob([JSON.stringify({ ...data, page: window.location.pathname, browserTime: new Date().toISOString() }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `system-health-${data.checkedAt.slice(0, 16).replace(/[:T]/g, '-')}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const banner = data && bannerText(data.summary, data.checks);
  const checkedAt = data ? new Date(data.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : null;

  return (
    <div>
      <PageHeader
        title="System health"
        description={`${checkedAt ? `Checked ${checkedAt} · ` : ''}Contact center and emergency notification · read-only, changes nothing`}
      >
        {(
          <div className="flex gap-2">
            <button type="button" className="btn-secondary inline-flex items-center gap-1.5" onClick={() => { refresh(true); setPhoneTick((n) => n + 1); }} disabled={busy}>
              <RefreshCw size={14} className={busy ? 'animate-spin' : ''} aria-hidden="true" /> Check again
            </button>
            <button type="button" className="btn-primary inline-flex items-center gap-1.5" onClick={download} disabled={!data}>
              <Download size={14} aria-hidden="true" /> Download report for support
            </button>
          </div>
        )}
      </PageHeader>

      {error && (
        <div role="alert" className="card mb-4 px-4 py-3 border-l-4 border-l-status-danger text-sm text-text-primary">
          {error}
        </div>
      )}
      {!data && !error && <div className="text-sm text-text-muted">Checking… (up to 5 seconds)</div>}

      {data && (
        <>
          <div className={`card mb-4 px-4 py-3 border-l-4 flex flex-wrap items-center gap-x-8 gap-y-2 ${banner.tone === 'bad' ? 'border-l-status-danger' : banner.tone === 'warn' ? 'border-l-status-warning' : 'border-l-status-success'}`}>
            <div>
              <div className="text-base font-semibold text-text-primary">{banner.title}</div>
              <div className="text-sm text-text-secondary">{banner.sub}</div>
            </div>
            <div className="flex gap-5 text-sm text-text-secondary">
              <span><b className="text-status-success text-base mr-1">{data.summary.ok}</b>OK</span>
              <span><b className="text-status-warning text-base mr-1">{data.summary.warn}</b>Warning</span>
              <span><b className="text-status-danger text-base mr-1">{data.summary.bad}</b>Problem</span>
            </div>
          </div>

          <ServerCard server={data.server} fs={data.freeswitch} checks={data.checks} />

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            {GROUPS.map((g) => {
              const rows = data.checks.filter((c) => c.group === g.id);
              if (!rows.length) return null;
              return (
                <section key={g.id} className="card" aria-label={g.title}>
                  <div className="flex items-baseline justify-between px-4 py-2.5 border-b border-surface-border">
                    <h2 className="text-sm font-semibold text-text-primary">{g.title}</h2>
                    {g.hint && <span className="text-xs text-text-muted">{g.hint}</span>}
                  </div>
                  <ul>{rows.map((c) => <CheckRow key={c.id} c={c} />)}</ul>
                </section>
              );
            })}
          </div>

          <p className="mt-4 text-xs text-text-muted">
            Only super admins see this page. Each check has 3 seconds to answer, so the page still opens when something is down.
            The report file holds these results only: no passwords, keys or full addresses. Fixes are made in their own screens.
          </p>
        </>
      )}

      {/* fs-enrs only (not in the fs-cc copy): the Phone system section. FreeSWITCH itself is in the checks above, so the
          Calling tile shows here only when those checks cannot be loaded. */}
      <div className="mt-4">
        <PhoneSystemSection
          heading="Phone system (FS-ENRS)"
          intro="Trunks and PBX connections by organization and whether their last change was applied, IVR deploys, and server rules FS-ENRS does not manage. The line checks above come from the contact center."
          showCalling={Boolean(error)} ownButton={false} refreshSignal={phoneTick} />
      </div>
    </div>
  );
}
