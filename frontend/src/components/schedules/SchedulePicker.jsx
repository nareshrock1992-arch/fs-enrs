import { useScheduleOptions, schedulePickerModel, scheduleIdOf } from '../../hooks/useScheduleOptions.js';

// Dropdown of the Contact Center's business-hours schedules. Stores the
// schedule id as a number (undefined when nothing is chosen). Used by the IVR
// "Check opening hours" step and the ENS "When to call" choice.
export default function SchedulePicker({ value, onChange, selectClassName, messageClassName = 'text-[11px]', ariaLabel = 'Opening hours' }) {
  const { options, loading, unavailable, retry } = useScheduleOptions(true);
  const { placeholder, items, message, canRetry } = schedulePickerModel({ options, loading, unavailable, value });
  const id = scheduleIdOf(value);
  return (
    <div>
      <select
        aria-label={ariaLabel}
        value={id === null ? '' : String(id)}
        onChange={e => onChange(scheduleIdOf(e.target.value) ?? undefined)}
        className={selectClassName}
      >
        <option value="">{placeholder}</option>
        {items.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {message && (
        <p className={`${messageClassName} mt-1 ${canRetry ? 'text-warning' : 'text-text-muted'}`}>
          {message}
          {canRetry && (
            <button type="button" onClick={retry} className="ml-1.5 text-brand hover:underline">Try again</button>
          )}
        </p>
      )}
    </div>
  );
}
