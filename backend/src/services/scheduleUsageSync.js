/**
 * Schedule usage sync (M4c). Tells fs-cc which fs-enrs items use which business-hours
 * schedule, so fs-cc can refuse to delete a schedule in use (409, names the items).
 *
 * Sent after IVR publish / flow delete and ENS configuration create / update / delete.
 * Always the FULL fs-enrs list (fs-cc replaces all rows of app "enrs"), so a missed
 * sync is repaired by the next one.
 *   - kind 'ivr': each live flow whose LATEST published version has a business_hours
 *     step; one item per (flow, schedule); ref_name = the IVR name.
 *   - kind 'ens': each ENS configuration with call_window = 'hours'; ref_name = its name.
 *
 * Fail-soft: never throws and never delays the request (fire and forget). If fs-cc is
 * not configured or unreachable it logs one line; a deleted schedule then only leads
 * callers down "Can't check" and ENS calls fail open.
 */
import { query } from '../db/pool.js';
import { logger } from '../infrastructure/index.js';
import { fsccConfigured, putUsage } from './fsccClient.js';

/** fs-cc keeps ref_name in VARCHAR(128) and rejects the whole list if one is longer. */
export const shortName = (name) => String(name ?? '').slice(0, 128);

/** Positive integer schedule ids used by business_hours steps in a flow graph. */
export function businessHoursScheduleIds(graph) {
  const ids = new Set();
  let g = graph;
  if (typeof g === 'string') { try { g = JSON.parse(g); } catch { return ids; } }
  const nodes = g && typeof g === 'object' ? g.nodes : null;
  if (!nodes || typeof nodes !== 'object') return ids;
  for (const node of Object.values(nodes)) {
    if (!node || node.type !== 'business_hours') continue;
    const id = Number(node.schedule_id);
    if (Number.isInteger(id) && id > 0) ids.add(id);
  }
  return ids;
}

/** Build the full fs-enrs usage list from the database. */
export async function buildEnrsUsage() {
  const items = [];

  const { rows: flows } = await query(
    `SELECT flow_uuid, name, graph FROM (
       SELECT DISTINCT ON (v.ivr_flow_id) f.flow_uuid, f.name, v.graph
         FROM ivr_flow_versions v
         JOIN ivr_flows f ON f.id = v.ivr_flow_id
        WHERE f.deleted_at IS NULL
        ORDER BY v.ivr_flow_id, v.version_number DESC
     ) latest
     WHERE latest.graph::text LIKE '%business_hours%'
     ORDER BY name`
  );
  for (const f of flows) {
    for (const sid of businessHoursScheduleIds(f.graph)) {
      items.push({ schedule_id: sid, kind: 'ivr', ref_id: `${f.flow_uuid}:${sid}`, ref_name: shortName(f.name) });
    }
  }

  const { rows: configs } = await query(
    `SELECT id, name, schedule_id FROM ens_configurations
      WHERE deleted_at IS NULL AND call_window = 'hours' AND schedule_id IS NOT NULL
      ORDER BY name`
  );
  for (const c of configs) {
    items.push({ schedule_id: Number(c.schedule_id), kind: 'ens', ref_id: String(c.id), ref_name: shortName(c.name) });
  }

  return items;
}

// One sync at a time; requests that arrive meanwhile coalesce into one more run.
let running = null;
let again = false;

async function runSync(reason) {
  if (!fsccConfigured()) {
    logger.debug({ module: 'scheduleUsageSync', reason }, 'fs-cc not configured — schedule usage not sent');
    return;
  }
  try {
    const items = await buildEnrsUsage();
    await putUsage(items);
    logger.info({ module: 'scheduleUsageSync', reason, count: items.length }, 'schedule usage sent to fs-cc');
  } catch (e) {
    logger.warn({ module: 'scheduleUsageSync', reason, cause: e?.reason || e?.code || e?.name },
      'schedule usage NOT sent to fs-cc (fs-cc may allow deleting a schedule in use)');
  }
}

/**
 * Fire-and-forget full usage sync. Returns the promise of the current run (tests await
 * it); request handlers must NOT await it.
 */
export function syncScheduleUsage(reason = 'change') {
  if (running) { again = true; return running; }
  running = (async () => {
    try {
      do { again = false; await runSync(reason); } while (again);
    } finally {
      running = null;
    }
  })();
  return running;
}

export const STARTUP_SYNC_DELAY_MS = 30_000;

/**
 * One usage sync ~30 s after backend start, so a sync missed while fs-cc or this
 * backend was down is repaired without waiting for the next change. Single attempt,
 * no retry; a failure is logged once by runSync. The timer never keeps the process alive.
 */
export function scheduleStartupUsageSync(delayMs = STARTUP_SYNC_DELAY_MS) {
  const t = setTimeout(() => { syncScheduleUsage('startup'); }, delayMs);
  t.unref?.();
  return t;
}
