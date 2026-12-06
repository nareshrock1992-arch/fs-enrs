// ENS "When to call" (M4c) — pure form logic, unit-tested.
//
//   Any time                  call_window 'any'   (default; how ENS always worked)
//   Only during opening hours call_window 'hours' + schedule_id (a Contact Center
//                             business-hours schedule). Calls and retries outside
//                             the hours wait for the next opening.
//
// Emergency blasts (started by phone) always call at once, whatever is chosen
// here — the backend's campaign engine decides that per blast, so the choice is
// a property of the configuration and the form says so in a hint.

import { scheduleIdOf } from '../../hooks/useScheduleOptions.js';

export const CALL_WINDOW_ANY = 'any';
export const CALL_WINDOW_HOURS = 'hours';

/** Form fields from a saved configuration; older rows without the fields read as "Any time". */
export function callWindowFromConfig(cfg) {
  const hours = cfg?.call_window === CALL_WINDOW_HOURS;
  return {
    call_window: hours ? CALL_WINDOW_HOURS : CALL_WINDOW_ANY,
    schedule_id: hours ? (scheduleIdOf(cfg?.schedule_id) ?? '') : '',
  };
}

/** The two fields sent on save. "Any time" → { 'any', null }. */
export function callWindowPayload(form) {
  if (form?.call_window !== CALL_WINDOW_HOURS) {
    return { call_window: CALL_WINDOW_ANY, schedule_id: null };
  }
  return { call_window: CALL_WINDOW_HOURS, schedule_id: scheduleIdOf(form.schedule_id) };
}

/** A message to show before saving, or '' when the choice is complete. */
export function callWindowError(form) {
  const p = callWindowPayload(form);
  if (p.call_window === CALL_WINDOW_HOURS && p.schedule_id === null) {
    return 'Choose which opening hours to follow, or pick "Any time".';
  }
  return '';
}
