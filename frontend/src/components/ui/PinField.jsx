import { useId, useState } from 'react';
import { notify } from './Toast.jsx';
import { useAuthStore } from '../../store/authStore.js';

// Blank = keep the current PIN (or no PIN). Otherwise 4–12 digits: callers type it on a phone keypad.
export function pinError(pin) {
  if (!pin) return '';
  return /^\d{4,12}$/.test(pin) ? '' : 'PIN must be 4 to 12 digits (numbers only).';
}

// Service PIN field for ENS / ERS configurations (W0 PR-A). The API never returns a PIN, only whether one is set
// (pin_set). Blank on save keeps the current PIN. A Super Admin can clear the wrong-PIN lockouts of the service.
export default function PinField({ label, hint, value, onChange, pinSet, configId, clearLockouts }) {
  const isSuperAdmin = useAuthStore((s) => s.user?.role === 'SUPER_ADMIN');
  const [busy, setBusy] = useState(false);
  const id = useId();
  const error = pinError(value);

  async function clear() {
    setBusy(true);
    try {
      await clearLockouts(configId);
      notify('PIN lockouts cleared', 'success');
    } catch (e) {
      notify(`PIN lockouts could not be cleared: ${e.message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      <input id={id} aria-describedby={`${id}-hint`} aria-invalid={error ? 'true' : undefined}
             className={`input${error ? ' border-red-500' : ''}`} type="password" value={value}
             onChange={(e) => onChange(e.target.value)}
             placeholder={pinSet ? 'PIN set — leave blank to keep it' : 'Leave blank for no PIN'}
             maxLength={12} autoComplete="new-password" inputMode="numeric" pattern="[0-9]*" />
      {error && <p className="text-[11px] text-red-500 mt-1" role="alert">{error}</p>}
      <p id={`${id}-hint`} className="text-[11px] text-text-muted mt-1">
        {hint}
      </p>
      {pinSet && isSuperAdmin && configId && clearLockouts && (
        <button type="button" className="btn-secondary btn-sm mt-2" onClick={clear} disabled={busy}>
          {busy ? 'Clearing…' : 'Clear PIN lockouts'}
        </button>
      )}
    </div>
  );
}
