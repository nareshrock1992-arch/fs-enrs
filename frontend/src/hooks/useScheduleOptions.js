import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client.js';

// Business-hours schedules for the IVR "Check opening hours" step and the ENS
// "When to call" choice. The schedules are made in the Contact Center
// (Business hours page); fs-enrs only reads the list through
// GET /api/v1/ivr/schedules, which answers 503 SCHEDULES_UNAVAILABLE when the
// Contact Center cannot be reached. A saved choice is never cleared because
// the list could not be loaded.
//
// Freshness: like the config pickers, every mount refetches; the last good
// list is shown meanwhile. Concurrent mounts share one request.

let cache = null;
let inflight = null;

const toOption = s => ({ id: Number(s.id), name: s.name || `Schedule #${s.id}`, time_zone: s.time_zone || '' });

export function loadSchedules() {
  if (!inflight) {
    inflight = api.ivr.schedules()
      .then(r => { cache = (r?.schedules || []).map(toOption); return cache; })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

/** Test hook: forget the cached list. */
export function resetScheduleCache() { cache = null; inflight = null; }

/**
 * enabled = false skips the request (e.g. no "Check opening hours" step on the
 * canvas, or the ENS campaign calls at any time).
 * Returns { options, loading, unavailable, retry }.
 */
export function useScheduleOptions(enabled = true) {
  const [options, setOptions] = useState(cache || []);
  const [loading, setLoading] = useState(enabled && !cache);
  const [unavailable, setUnavailable] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    if (cache) setOptions(cache); else setLoading(true);
    loadSchedules()
      .then(opts => { if (!cancelled) { setOptions(opts); setUnavailable(false); } })
      .catch(() => { if (!cancelled) setUnavailable(true); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [enabled, attempt]);

  const retry = useCallback(() => { setUnavailable(false); setAttempt(a => a + 1); }, []);
  return { options, loading, unavailable, retry };
}

/** The schedule id a picker value stands for, or null when nothing is chosen. */
export function scheduleIdOf(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Pure view model of a schedule dropdown — what the admin sees for each
 * state. The saved id is always kept as an option, so the browser never shows
 * a different schedule over it and a failed load never clears the choice.
 *
 * Returns { placeholder, items: [{ value, label }], message, canRetry }.
 */
export function schedulePickerModel({ options = [], loading = false, unavailable = false, value }) {
  const id = scheduleIdOf(value);
  const known = id !== null && options.some(o => Number(o.id) === id);
  const items = options.map(o => ({
    value: String(o.id),
    label: o.time_zone ? `${o.name} (${o.time_zone})` : o.name,
  }));
  if (id !== null && !known && !loading) {
    // Unavailable: the list could not be read, so the schedule may well exist —
    // say only that it is the saved choice. Loaded but missing: it was deleted.
    items.unshift({
      value: String(id),
      label: unavailable && options.length === 0 ? `Schedule #${id} (saved choice)` : `Schedule #${id} (not found)`,
    });
  }
  let placeholder = 'Choose opening hours…';
  if (loading) placeholder = 'Loading schedules…';
  else if (unavailable && options.length === 0) placeholder = 'Schedules unavailable';
  else if (options.length === 0) placeholder = 'No schedules yet';
  const message = unavailable
    ? 'Schedules unavailable — try again'
    : (!loading && options.length === 0 ? 'No schedules yet. Add one in the Contact Center under Business hours.' : '');
  return { placeholder, items, message, canRetry: unavailable };
}

/** Display name for a schedule id (canvas subtitle): its name, else "Schedule #<id>". */
export function scheduleName(options, value) {
  const id = scheduleIdOf(value);
  if (id === null) return undefined;
  const o = (options || []).find(x => Number(x.id) === id);
  return o ? o.name : `Schedule #${id}`;
}
