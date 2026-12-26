import { useId } from 'react';
import { validateEntry } from './utils/validateEntry.js';
import { MASK, isSecretEntry, isMaskedEntry, secretInputValue, SECRET_HINT, SECRET_PLACEHOLDER } from './utils/secretFields.js';

/**
 * RichInput — type-aware input control for a single configuration entry.
 *
 * Reads the entry type from entry.metadata.type (Phase 7.3A+) with
 * backward-compat fallback to entry.type. Renders the correct control
 * and shows an inline validation error when the value is invalid.
 *
 * Props:
 *   entry    — ConfigurationObject from the API
 *   value    — current display value (string)
 *   onChange — fn(newValue: string)
 *   disabled — greys out the control when true
 */
export default function RichInput({ entry, value, onChange, disabled = false }) {
  const hintId  = useId();
  const meta    = entry.metadata ?? entry;
  const type    = meta.type ?? entry.type ?? 'string';
  const options = meta.validation?.allowedValues ?? meta.options ?? null;

  // D4: secret field. The stored value never reaches the screen (it arrives as ••••); the input shows only what
  // the admin types. Empty = keep the current value (ConfigCard reverts the change; nothing erases the secret).
  if (isSecretEntry(entry)) {
    const masked = isMaskedEntry(entry);
    const typed  = secretInputValue(value);
    if (meta.editable === false || type === 'readonly') {
      return <span className="font-mono text-sm text-text-muted px-1">{masked ? MASK : 'Not set'}</span>;
    }
    return (
      <div>
        <input
          type="password"
          autoComplete="new-password"
          value={typed}
          disabled={disabled}
          placeholder={masked ? SECRET_PLACEHOLDER : ''}
          aria-label={`${meta.label || entry.key} (hidden value)`}
          aria-describedby={masked ? hintId : undefined}
          onChange={e => onChange(e.target.value)}
          className={[
            'w-full rounded-lg border border-surface-border bg-surface-bg px-2 py-1.5 text-sm font-mono',
            'text-text-primary placeholder-text-muted focus:outline-none focus:ring-2 focus:ring-brand/50 disabled:opacity-40',
          ].join(' ')}
        />
        {masked && (
          <p id={hintId} className="text-[10px] text-text-muted mt-0.5 px-0.5 leading-snug" data-testid="secret-hint">
            {typed ? 'A new value will replace the current one. Clear the field to keep the current value.' : SECRET_HINT}
          </p>
        )}
      </div>
    );
  }

  // Read-only: editable=false or type='readonly'
  if (meta.editable === false || type === 'readonly') {
    return (
      <span className="font-mono text-sm text-text-muted px-1 select-all" title={value}>
        {value || '—'}
      </span>
    );
  }

  const { valid, error } = validateEntry(entry, value);

  const baseCls = [
    'w-full rounded-lg border bg-surface-bg px-2 py-1.5 text-sm text-text-primary font-mono',
    'focus:outline-none focus:ring-2 focus:ring-brand/50 disabled:opacity-40',
    valid ? 'border-surface-border' : 'border-red-400 dark:border-red-600',
  ].join(' ');

  let control;

  if (type === 'boolean') {
    control = (
      <select value={value ?? 'true'} disabled={disabled}
        onChange={e => onChange(e.target.value)} className={baseCls}>
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  } else if (type === 'enum' && options) {
    control = (
      <select value={value ?? ''} disabled={disabled}
        onChange={e => onChange(e.target.value)} className={baseCls}>
        {options.map(o => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  } else if (type === 'multiline') {
    control = (
      <textarea
        value={value ?? ''}
        disabled={disabled}
        rows={3}
        onChange={e => onChange(e.target.value)}
        className={`${baseCls} resize-y`}
      />
    );
  } else {
    control = (
      <input
        type={type === 'password' ? 'password' : 'text'}
        value={value ?? ''}
        disabled={disabled}
        onChange={e => onChange(e.target.value)}
        className={baseCls}
      />
    );
  }

  return (
    <div>
      {control}
      {!valid && error && (
        <p className="text-[10px] text-red-500 dark:text-red-400 mt-0.5 px-0.5">{error}</p>
      )}
    </div>
  );
}
