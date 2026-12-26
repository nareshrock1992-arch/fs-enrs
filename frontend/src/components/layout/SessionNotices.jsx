import { useEffect, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Clock, WifiOff } from 'lucide-react';
import { api } from '../../api/client.js';
import { useAuthStore } from '../../store/authStore.js';
import {
  subscribeSession, getSessionState, expiryWarningDue, formatEndTime, rememberReturnTo,
} from '../../api/session.js';

// Two calm, one-line notices under the header (0d):
// - the server could not check sessions for a moment (it retries; nobody is signed out);
// - the session reaches its maximum length soon. Calls and campaigns keep running on the
//   server either way; signing in again only renews this browser's session.
export default function SessionNotices() {
  const { expiresAt, unavailable } = useSyncExternalStore(subscribeSession, getSessionState);
  const [now, setNow] = useState(() => Date.now());
  const logout   = useAuthStore(s => s.logout);
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    if (!expiresAt) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, [expiresAt]);

  async function signInAgain() {
    const r = await api.logout();
    if (r?.unavailable) return;                                     // server unavailable: stay
    rememberReturnTo(`${location.pathname}${location.search}`);   // come back to this page
    logout();
    navigate('/login');
  }

  const warn = expiresAt && expiryWarningDue(expiresAt, now);
  if (!unavailable && !warn) return null;

  return (
    <div className="shrink-0">
      {unavailable && (
        <div role="status"
             className="flex items-center gap-2 px-4 py-1.5 text-xs text-text-secondary
                        bg-warning/10 border-b border-surface-border">
          <WifiOff size={13} className="text-warning shrink-0" />
          Service temporarily unavailable — retrying
        </div>
      )}
      {warn && (
        <div role="status"
             className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5 text-xs text-text-primary
                        bg-info/10 border-b border-surface-border">
          <Clock size={13} className="text-info shrink-0" />
          <span className="flex-1 min-w-0">
            Your session ends at {formatEndTime(expiresAt)}. Sign in again to keep working.
          </span>
          <button type="button" onClick={signInAgain} className="btn-secondary btn-sm">Sign in</button>
        </div>
      )}
    </div>
  );
}
