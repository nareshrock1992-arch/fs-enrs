import { useCallback, useEffect, useState } from 'react';
import { WifiOff } from 'lucide-react';
import { api } from '../../api/client.js';
import { useAuthStore } from '../../store/authStore.js';
import Modal from '../ui/Modal.jsx';
import Badge from '../ui/Badge.jsx';
import { confirmAction } from '../ui/ConfirmDialog.jsx';
import { notify } from '../ui/Toast.jsx';
import {
  roleLabel, deviceText, relativeTime, exactTime, endedText, isUnavailable, endErrorText, endOtherOwn, endOthersDone, itemsOf,
} from '../../pages/security/sessionsModel.js';

// "Your account" (0d): who you are signed in as, and the devices you are signed in on.
// There is no separate profile page; this opens from your name in the header.
export default function MySessionsDialog({ onClose }) {
  const user = useAuthStore((s) => s.user);
  return (
    <Modal title="Your account" onClose={onClose} size="lg">
      <dl className="grid grid-cols-3 gap-x-3 gap-y-1.5 text-sm mb-5">
        <dt className="text-xs font-semibold text-text-muted">Name</dt>
        <dd className="col-span-2 text-text-primary break-words">{user?.fullName || '—'}</dd>
        <dt className="text-xs font-semibold text-text-muted">E-mail</dt>
        <dd className="col-span-2 text-text-primary break-words">{user?.email || '—'}</dd>
        <dt className="text-xs font-semibold text-text-muted">Role</dt>
        <dd className="col-span-2 text-text-primary">{roleLabel(user?.role)}</dd>
      </dl>
      <MySessions />
    </Modal>
  );
}

export function MySessions() {
  const me = useAuthStore((s) => s.user);
  const [items, setItems]     = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState(null);   // { unavailable } | { message }
  const [busy, setBusy]       = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setItems(itemsOf(await api.mySessions()));
      setError(null);
    } catch (e) {
      setItems([]);
      setError(isUnavailable(e) ? { unavailable: true } : { message: e?.message || 'Your sessions could not be loaded.' });
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const others = items.filter((s) => s.status === 'live' && !s.current);

  async function endOne(s) {
    const ok = await confirmAction({
      title: 'Sign out this device?',
      message: `${deviceText(s)} is signed out at once. Anything not yet saved there is lost. This device stays signed in.`,
      confirmLabel: 'Sign out device',
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api.endMySession(s.sid);
      notify('That device is signed out.', 'success');
    } catch (e) {
      notify(endErrorText(e), [404, 409].includes(e?.status) ? 'warning' : 'error');
    } finally {
      setBusy(false);
      load();
    }
  }

  async function endOthers() {
    const ok = await confirmAction({
      title: 'Sign out other devices?',
      message: `Your ${others.length === 1 ? 'other device is' : `${others.length} other devices are`} signed out at once. Anything not yet saved there is lost. This device stays signed in.`,
      confirmLabel: 'Sign out other devices',
    });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await endOtherOwn(api);
      notify(endOthersDone(r.ended), 'success');
    } catch (e) {
      notify(endErrorText(e), 'error');
    } finally {
      setBusy(false);
      load();
    }
  }

  return (
    <section aria-labelledby="my-sessions-title">
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <h3 id="my-sessions-title" className="text-sm font-semibold text-text-primary flex-1">Signed-in devices</h3>
        {others.length > 0 && (
          <button type="button" className="btn-secondary btn-sm" onClick={endOthers} disabled={busy}>
            Sign out other devices
          </button>
        )}
      </div>
      {error?.unavailable ? (
        <p className="flex items-center gap-2 text-xs text-text-secondary" role="status">
          <WifiOff size={13} className="text-warning shrink-0" aria-hidden="true" />
          Service temporarily unavailable. Try again in a moment.
          <button type="button" className="btn-ghost btn-sm" onClick={load}>Try again</button>
        </p>
      ) : error ? (
        <p className="text-xs text-danger" role="alert">
          {error.message} <button type="button" className="btn-ghost btn-sm" onClick={load}>Try again</button>
        </p>
      ) : loading && items.length === 0 ? (
        <p className="text-xs text-text-muted">Loading…</p>
      ) : items.length === 0 ? (
        <p className="text-xs text-text-muted">No sessions to show.</p>
      ) : (
        <ul className="divide-y divide-surface-border border border-surface-border rounded-lg">
          {items.map((s) => (
            <li key={s.sid} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-text-primary">
                  {deviceText(s)}
                  {s.current && <Badge variant="brand" className="ml-2">This device</Badge>}
                </p>
                <p className="text-text-muted">
                  {s.ip || '—'} · signed in <span title={exactTime(s.createdAt)}>{relativeTime(s.createdAt)}</span>
                  {' '}· last activity <span title={exactTime(s.lastActiveAt)}>{relativeTime(s.lastActiveAt)}</span>
                </p>
              </div>
              {s.status !== 'live' ? (
                <span className="text-text-muted" title={exactTime(s.endedAt)}>{endedText(s, me?.id)}</span>
              ) : s.current ? (
                <span className="text-text-muted">To end it, sign out</span>
              ) : (
                <button type="button" className="btn-ghost btn-sm text-danger" onClick={() => endOne(s)} disabled={busy}>
                  Sign out
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
