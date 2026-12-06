/**
 * ENS "When to call" (M4c). Decides whether a campaign may dial now.
 *
 * Only campaigns whose ENS configuration says call_window = 'hours' (with a schedule)
 * are gated, and never a phone-triggered blast (triggered_via = 'PHONE'): that is the
 * emergency path and always calls at once. Every other campaign is untouched — the
 * engine does not even call this module for them.
 *
 *   open                 → dial
 *   closed / holiday     → wait until next_change (or +15 min when fs-cc gives none)
 *   fs-cc error / 404    → dial anyway (fail open) and log
 *
 * Answers are cached per schedule (at most 60 s, never past next_change; errors 30 s)
 * so the 1-second engine tick does not call fs-cc every second.
 */
import { scheduleStatus } from './fsccClient.js';
import { logger } from '../infrastructure/index.js';

export const DEFAULT_DEFER_MS = 15 * 60_000;
const MIN_DEFER_MS   = 30_000;
const CACHE_OK_MS    = 60_000;
const CACHE_ERROR_MS = 30_000;

const cache = new Map();   // schedule_id → { expires, result }

/** True when the campaign must follow its schedule's opening hours. */
export function isHoursGated(campaign) {
  return !!campaign
    && campaign.call_window === 'hours'
    && Number.isInteger(Number(campaign.schedule_id)) && Number(campaign.schedule_id) > 0
    && campaign.triggered_via !== 'PHONE';
}

/**
 * → { dial: true, state }                       open, or fail open (state 'unknown')
 * → { dial: false, state, until: Date }         closed / holiday
 */
export async function checkCallWindow(campaign, nowMs = Date.now()) {
  const sid = Number(campaign.schedule_id);
  const hit = cache.get(sid);
  if (hit && hit.expires > nowMs) return hit.result;

  let result;
  let expires;
  try {
    const st = await scheduleStatus(sid);
    if (st.state === 'open') {
      result = { dial: true, state: 'open' };
    } else {
      const next = st.next_change ? st.next_change.getTime() : null;
      const untilMs = next && next > nowMs ? Math.max(next, nowMs + MIN_DEFER_MS) : nowMs + DEFAULT_DEFER_MS;
      result = { dial: false, state: st.state, until: new Date(untilMs) };
    }
    const changeMs = st.next_change ? st.next_change.getTime() : Infinity;
    expires = Math.min(nowMs + CACHE_OK_MS, changeMs > nowMs ? changeMs : nowMs + CACHE_OK_MS);
  } catch (e) {
    logger.warn({ module: 'ensCallWindow', campaignId: campaign.id, scheduleId: sid, cause: e?.reason || e?.name },
      'opening hours could not be read — calling anyway (fail open)');
    result = { dial: true, state: 'unknown' };
    expires = nowMs + CACHE_ERROR_MS;
  }
  cache.set(sid, { expires, result });
  return result;
}

/** Test hook. */
export function _resetCallWindowCache() { cache.clear(); }
