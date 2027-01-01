import { useEffect, useRef, useState } from 'react';
import { api } from '../../api/client.js';
import { useAuthStore } from '../../store/authStore.js';
import Drawer from '../../components/ui/Drawer.jsx';
import {
  DESTINATION_KINDS, kindOf, initialForm, formError, payloadOf, destinationOptions, saveErrorText,
} from './numberFormModel.js';

// Add or edit one number (Number Management increment 1). Saving only changes the platform's record: calls follow it
// once the phone system has a rule for the number. The page runs "Test a number" right after saving to show that.
export default function NumberForm({ open, item = null, onClose, onSaved }) {
  const [form, setForm]   = useState(initialForm(item));
  const [lists, setLists] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy]   = useState(false);
  const firstRef = useRef(null);
  const activeTenantId = useAuthStore((s) => s.activeTenantId);

  useEffect(() => {
    if (!open) return;
    setForm(initialForm(item));
    setError(null);
    setBusy(false);
    setLists(null);
    let live = true;
    // Super Admin in All Tenants mode editing a number: the destinations of THAT number's tenant (with a tenant chosen,
    // the API client adds it itself).
    const q = !activeTenantId && item?.tenant?.id ? { limit: 1000, tenant_id: item.tenant.id } : { limit: 1000 };
    Promise.all([api.ivr.list(q), api.ens.list(q), api.ers.list(q)])
      .then(([ivr, ens, ers]) => { if (live) setLists({ ivr: ivr?.flows || [], ens: ens?.configurations || [], ers: ers?.configurations || [] }); })
      .catch(() => { if (live) setLists({ ivr: [], ens: [], ers: [], failed: true }); });
    setTimeout(() => firstRef.current?.focus(), 0);
    return () => { live = false; };
  }, [open, item, activeTenantId]);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v, ...(k === 'kind' ? { destinationId: '' } : {}) }));
  const options = destinationOptions(form.kind, lists);
  const kind = kindOf(form.kind);

  async function save(e) {
    e.preventDefault();
    const bad = formError(form);
    if (bad) { setError(bad); return; }
    setBusy(true);
    setError(null);
    try {
      const body = payloadOf(form);
      const saved = item ? await api.services.update(item.id, body) : await api.services.create(body);
      onSaved?.(saved?.number ?? body.number);
    } catch (err) {
      setError(saveErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer open={open} onClose={onClose} size="md"
            title={item ? `Edit ${item.number}` : 'Add a number'}
            subtitle="Which number, and what answers its calls."
            footer={(
              <div className="flex justify-end gap-2">
                <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
                <button type="submit" form="number-form" className="btn-primary" disabled={busy || !lists}>{busy ? 'Saving…' : 'Save'}</button>
              </div>
            )}>
      <form id="number-form" className="px-5 py-4 space-y-4" onSubmit={save} noValidate>
        <div>
          <label className="label" htmlFor="nf-number">Number</label>
          <input id="nf-number" ref={firstRef} className="input font-mono" inputMode="tel" autoComplete="off" placeholder="e.g. 1222"
                 value={form.number} onChange={(e) => set('number', e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="nf-label">Label <span className="text-text-muted font-normal">(optional)</span></label>
          <input id="nf-label" className="input" autoComplete="off" placeholder="e.g. Medical emergency"
                 value={form.label} onChange={(e) => set('label', e.target.value)} />
        </div>
        <fieldset className="space-y-3">
          <legend className="label">Calls go to</legend>
          <select aria-label="Kind of destination" className="input" value={form.kind} onChange={(e) => set('kind', e.target.value)}>
            {DESTINATION_KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
          </select>
          <select aria-label={kind.label} className="input" value={form.destinationId} disabled={!lists}
                  onChange={(e) => set('destinationId', e.target.value)}>
            <option value="">{!lists ? 'Loading…' : lists.failed ? 'Could not be loaded' : options.length ? `Choose the ${kind.label}` : `No ${kind.label} set up yet`}</option>
            {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          {lists?.failed && <p className="text-xs text-danger">The list could not be loaded. Close and try again.</p>}
          <p className="text-xs text-text-muted">
            Extensions, phones on a customer PBX and contact-centre queues come later. A trunk is the line calls arrive
            on, not where they go.
          </p>
        </fieldset>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.active} onChange={(e) => set('active', e.target.checked)} />
          Switched on
        </label>
        <p className="text-xs text-text-muted">
          Saving changes the platform&apos;s setup only. After saving, the page tests the number and tells you if the phone
          system still needs a step (for example deploying the IVR).
        </p>
        {error && <p className="text-sm text-danger" role="alert">{error}</p>}
      </form>
    </Drawer>
  );
}
