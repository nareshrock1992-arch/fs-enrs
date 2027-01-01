import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw, ChevronRight } from 'lucide-react';
import { api } from '../../api/client.js';
import { useAuthStore } from '../../store/authStore.js';
import PageHeader from '../../components/ui/PageHeader.jsx';
import { DOT, TEXT_TONE, tiles, trunkTone, ivrTone, whenText, statusErrorText } from './phoneStatusModel.js';

// PBX REL-1 slice 2 — Phone system status (read-only). Is calling working, are the trunks and PBX connections up,
// was the last change applied, and (Super Admin) what on the server the platform does not manage. Same design
// language as OPS-10 System Health (cards, dots, plain rows). Super Admin sees this as the first section of System
// Health; tenant admins open it from Telephony & routing → Phone system and see only their own items.

const REFRESH_MS = 30_000;
const TONE_WORD = { ok: 'Fine', warn: 'Warning', bad: 'Problem', off: 'Information' };

function Tile({ t }) {
  return (
    <div className="p-3 sm:p-4 min-w-0">
      <div className="text-xs text-text-muted">{t.label}</div>
      <div className={`text-sm font-semibold my-0.5 break-words ${TEXT_TONE[t.tone] || 'text-text-primary'}`}>
        <span aria-hidden="true">● </span>{t.value}
      </div>
      {t.sub && <div className="text-xs text-text-secondary break-words">{t.sub}</div>}
    </div>
  );
}

function Row({ tone, title, text, extra, link }) {
  const body = (
    <>
      <span role="img" className={`mt-1.5 h-2 w-2 rounded-full ${DOT[tone] || DOT.off}`} aria-label={TONE_WORD[tone] || TONE_WORD.off} />
      <div className="min-w-0">
        <div className="text-sm font-semibold text-text-primary break-words">{title}</div>
        {text && <div className="text-sm text-text-secondary">{text}</div>}
        {extra && <div className="text-xs text-text-muted mt-0.5">{extra}</div>}
      </div>
      {link ? <ChevronRight size={14} className="mt-1 text-text-muted" aria-hidden="true" /> : <span />}
    </>
  );
  const cls = 'grid grid-cols-[14px_1fr_14px] gap-2.5 px-4 py-2.5 border-b border-surface-hover last:border-0';
  return <li>{link ? <Link to={link} className={`${cls} hover:bg-surface-hover`}>{body}</Link> : <div className={cls}>{body}</div>}</li>;
}

function Card({ title, hint, children, label }) {
  return (
    <section className="card" aria-label={label || title}>
      <div className="flex items-baseline justify-between gap-2 px-4 py-2.5 border-b border-surface-border">
        <h3 className="text-sm font-semibold text-text-primary">{title}</h3>
        {hint && <span className="text-xs text-text-muted">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

/** Pure view of the status answer (tested with static rendering). */
export function PhoneSystemBody({ data, error, showCalling = true, platform = false }) {
  const alert = error
    ? <div role="alert" className="card px-4 py-3 border-l-4 border-l-status-danger text-sm text-text-primary">{error}{data ? ' The last known state is shown below.' : ''}</div>
    : null;
  if (!data && alert) return alert;
  if (!data) return <div className="text-sm text-text-muted" role="status">Checking the phone system…</div>;

  const ts = tiles(data, { showCalling, platform });
  const trunks = Array.isArray(data.trunks?.items) ? data.trunks.items : [];
  const flows = Array.isArray(data.ivr?.items) ? data.ivr.items : [];
  const attention = data.attention || [];

  return (
    <div className="space-y-4">
      {alert}
      <section className="card" aria-label="Phone system summary">
        <div className={`grid grid-cols-1 sm:grid-cols-2 ${ts.length >= 4 ? 'lg:grid-cols-4' : 'lg:grid-cols-3'} divide-y sm:divide-y-0 sm:divide-x divide-surface-border/60`}>
          {ts.map((t) => <Tile key={t.id} t={t} />)}
        </div>
      </section>

      <Card title="Needs attention" hint={attention.length ? `${attention.length} item${attention.length === 1 ? '' : 's'}` : ''}>
        {attention.length
          ? <ul>{attention.map((a, i) => <Row key={i} tone={a.tone} title={a.text} text="" link={a.link} />)}</ul>
          : <p className="px-4 py-3 text-sm text-text-secondary">Nothing needs attention.</p>}
      </Card>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Card title="Trunks and PBX connections" hint={data.trunks?.available === false ? 'state not checked' : 'live from the phone system'}>
          {trunks.length ? (
            <ul>
              {trunks.map((t) => (
                <Row key={t.name} tone={trunkTone(t)} title={`${t.name} · ${t.kind}`}
                  text={`${t.stateText} · ${t.appliedText}${t.lastAppliedAt ? ` ${whenText(t.lastAppliedAt)}` : ''}`}
                  extra={[platform && t.tenant, platform && t.message].filter(Boolean).join(' · ')} />
              ))}
            </ul>
          ) : <p className="px-4 py-3 text-sm text-text-secondary">{data.trunks?.reason || 'No trunks or PBX connections are set up.'}</p>}
          {platform && data.trunks?.serverOnly?.length > 0 && (
            <p className="px-4 py-2.5 border-t border-surface-border text-xs text-text-muted">
              Also running on the server, set up outside the platform (read-only): {data.trunks.serverOnly.map((s) => `${s.name} (${s.stateText.toLowerCase()})`).join(', ')}.
            </p>
          )}
        </Card>

        <Card title="IVR call flows" hint={data.ivr?.sharedFile ? `on the phone system: ${data.ivr.sharedFile.text.toLowerCase()}` : ''}>
          {flows.length ? (
            <ul>
              {flows.slice(0, 12).map((f, i) => (
                <Row key={f.id || `${f.name}-${i}`} tone={ivrTone(f)} title={f.name}
                  text={`${f.text}${f.lastDeployAt ? ` · last deploy ${whenText(f.lastDeployAt)}` : ''}`}
                  extra={platform ? [f.tenant, f.by && `by ${f.by}`].filter(Boolean).join(' · ') : ''} />
              ))}
            </ul>
          ) : <p className="px-4 py-3 text-sm text-text-secondary">{data.ivr?.reason || 'No IVR has been published yet.'}</p>}
          {flows.length > 12 && <p className="px-4 py-2 text-xs text-text-muted border-t border-surface-border">{flows.length - 12} more on the Deployment page.</p>}
          {platform && data.ivr?.sharedFile?.message && (
            <p className="px-4 py-2 text-xs text-text-muted border-t border-surface-border">{data.ivr.sharedFile.message}</p>
          )}
        </Card>
      </div>

      {platform && data.unmanaged?.available && data.unmanaged.total > 0 && (
        <Card title="Rules on the server not managed by the platform" hint="read-only">
          <ul>
            {data.unmanaged.groups.map((g) => (
              <Row key={g.owner} tone="off" title={`${g.count} · ${g.label}`} text="" />
            ))}
          </ul>
          <p className="px-4 py-2.5 border-t border-surface-border text-xs text-text-muted">
            These are normal on a shared server (for example a customer PBX or the contact center). See which numbers they answer on the{' '}
            <Link to="/numbers" className="text-brand hover:underline">Numbers</Link> page.
          </p>
        </Card>
      )}
    </div>
  );
}

/** Loads /pbx/status and refreshes it. Used on System Health (Super Admin) and on the Phone system page. */
export function PhoneSystemSection({ showCalling = true, heading = null, intro = null, ownButton = true, refreshSignal = 0 }) {
  const me = useAuthStore((s) => s.user);
  const tenantId = useAuthStore((s) => s.activeTenantId);
  const platform = me?.role === 'SUPER_ADMIN';
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;            // an older answer arriving late never replaces a newer one
    setBusy(true);
    try {
      const d = await api.pbx.status();
      if (mine === seq.current) { setData(d); setError(null); }
    } catch (e) {
      if (mine === seq.current) setError(statusErrorText(e));
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    setData(null);                          // another tenant selected: never show the previous tenant's rows or error
    setError(null);
    refresh();
    const t = setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
    return () => { clearInterval(t); seq.current += 1; };
  }, [refresh, tenantId]);

  // The host page's own "Check again" (System Health) refreshes this section too: one button for the whole page.
  useEffect(() => { if (refreshSignal) refresh(); }, [refreshSignal, refresh]);

  return (
    <div className="mb-4">
      {heading && (
        <div className="flex items-center justify-between gap-2 mb-2">
          <h2 className="text-sm font-semibold text-text-primary">{heading}</h2>
          {ownButton && <button type="button" className="btn-secondary inline-flex items-center gap-1.5 text-xs" onClick={refresh} disabled={busy}>
            <RefreshCw size={12} className={busy ? 'animate-spin' : ''} aria-hidden="true" /> Check again
          </button>}
        </div>
      )}
      {intro && <p className="text-xs text-text-muted -mt-1 mb-2">{intro}</p>}
      <PhoneSystemBody data={data} error={error} showCalling={showCalling} platform={platform} />
    </div>
  );
}

/** Telephony & routing → Phone system. */
export default function PhoneSystemPage() {
  return (
    <div>
      <p className="text-xs text-text-muted mb-1">Telephony &amp; routing</p>
      <PageHeader title="Phone system" description="Is calling working, are your trunks connected, and was your last change applied? Read-only." />
      <PhoneSystemSection heading="Status" />
      <p className="text-xs text-text-muted">
        Updates every 30 seconds. Nothing on this page changes anything; fixes are made on the pages each row links to.
      </p>
    </div>
  );
}
