import { useState } from 'react';
import { ShieldAlert, RefreshCw, AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';
import { api } from '../../api/client.js';
import { inspectionStatus, findingLabel, numberLabel, ownerCounts, groupReasons, splitFindings } from './inspectionView.js';

// R1 T3 — read-only dialplan inspection (super-admin). Runs only when asked; never changes anything.
const TONE = {
  ok: 'text-emerald-600 dark:text-emerald-400',
  warn: 'text-amber-600 dark:text-amber-400',
  bad: 'text-red-600 dark:text-red-400',
};
const ICON = { ok: CheckCircle2, warn: AlertTriangle, bad: XCircle };

export default function DialplanInspectionCard() {
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function run() {
    setLoading(true); setError('');
    try { setResult(await api.platformConfig.inspectDialplan()); }
    catch (e) { setError(e?.message || 'Inspection failed.'); }
    finally { setLoading(false); }
  }

  const st = inspectionStatus(result);
  const Icon = ICON[st.tone];
  return (
    <div className="card space-y-3 lg:col-span-2" data-testid="dialplan-inspection">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <ShieldAlert size={14} className="text-brand shrink-0" />
          <div>
            <h2 className="text-sm font-bold text-text-primary leading-none">Dialplan inspection</h2>
            <p className="text-[10px] text-text-muted mt-0.5">Who owns each live dialplan entry, and which ones can listen to or take over calls. Read-only.</p>
          </div>
        </div>
        <button type="button" onClick={run} disabled={loading} className="btn-ghost text-xs">
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} aria-hidden="true" /> {result ? 'Inspect again' : 'Inspect now'}
        </button>
      </div>

      {error && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p>}

      <div className={`flex items-start gap-2 text-xs ${TONE[st.tone]}`} data-testid="inspection-status">
        <Icon size={13} className="shrink-0 mt-0.5" aria-hidden="true" />
        <div><span className="font-semibold">{st.title}.</span> <span className="text-text-muted">{st.detail}</span></div>
      </div>

      {result && (
        <>
          {!result.complete && (
            <ul className="text-[11px] text-red-600 dark:text-red-400 list-disc pl-5" data-testid="incomplete-reasons">
              {groupReasons(result.incompleteReasons).map((r, i) => (
                <li key={i}>{r.detail}{r.count > 1 && <span className="text-text-muted"> (×{r.count})</span>}</li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-3 text-[11px] text-text-muted">
            <span>{result.summary.contexts} contexts ({result.summary.reachableContexts} in use)</span>
            <span>{result.summary.entries} entries:</span>
            {ownerCounts(result).map((o) => <span key={o.owner}>{o.owner} {o.count}</span>)}
            <span>Inspected {new Date(result.inspectedAt).toLocaleTimeString()}</span>
          </div>
          {(() => {
            const { attention, background } = splitFindings(result.findings);
            return (
              <>
                {attention.length > 0 && <FindingsTable rows={attention} testid="inspection-finding" />}
                {background.length > 0 && (
                  <details className="text-[11px]" data-testid="inspection-background">
                    <summary className="cursor-pointer text-text-muted">
                      {background.length} more entr{background.length === 1 ? 'y' : 'ies'} could not be fully checked
                      (routes known only during the call, scripts, information) — show
                    </summary>
                    <FindingsTable rows={background} muted testid="inspection-background-finding" />
                  </details>
                )}
              </>
            );
          })()}
        </>
      )}
    </div>
  );
}

function FindingsTable({ rows, muted = false, testid }) {
  return (
    <table className="w-full text-[11px]">
      <thead>
        <tr className="text-left text-text-muted">
          <th className="py-1 pr-2">Context · position</th><th className="py-1 pr-2">Entry</th>
          <th className="py-1 pr-2">Number</th><th className="py-1">Finding</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((f, i) => (
          <tr key={i} className="border-t border-surface-border" data-testid={testid}>
            <td className="py-1 pr-2 font-mono">{f.context} · {f.index}</td>
            <td className="py-1 pr-2">{f.name}</td>
            <td className="py-1 pr-2 font-mono">{numberLabel(f.numbers)}</td>
            <td className={`py-1 ${muted || f.severity === 'info' ? 'text-text-muted' : 'text-red-600 dark:text-red-400'}`}>{findingLabel(f)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
