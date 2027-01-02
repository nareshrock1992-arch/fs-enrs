import { query } from '../../db/pool.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { upsertRecordingStart, closeRecording } from '../recordingController.js';
import { getQueueEligibility } from '../../services/eslService.js';
import { withReportTags } from '../../utils/ivrReportTags.js';
import { transferContextFor } from '../../services/routingContext.js';
import { graphServiceProblems } from '../../services/tenantLink.js';
import { logger } from '../../infrastructure/index.js';

/**
 * GET /api/v1/internal/ivr/lookup?number=<e164_number>
 *
 * Called by FreeSWITCH Lua on every inbound call.
 * Returns the latest published version's frozen graph JSON.
 * Returns 404 if the number has no bound published flow, or (F-7) the flow names
 * an ENS/ERS service that is not the number's tenant's → the executor's failsafe.
 */
export const ivrLookup = asyncHandler(async (req, res) => {
  const rawNumber = req.query.number;
  if (!rawNumber || typeof rawNumber !== 'string') {
    return res.status(400).json({ error: 'number query param required' });
  }

  // Normalise: strip everything except digits and leading +
  const number = rawNumber.trim().replace(/[^\d+]/g, '');
  if (number.length < 3 || number.length > 20) {
    return res.status(400).json({ error: 'Invalid number format' });
  }

  // Look up emergency_number → bound ivr_flow → latest published version
  // tenant_id scoped through emergency_numbers to prevent cross-tenant graph exposure
  const { rows: [row] } = await query(
    `SELECT
       en.number,
       en.type        AS number_type,
       en.tenant_id,
       f.flow_uuid,
       f.name         AS flow_name,
       v.version_number,
       v.version_uuid,
       v.graph,
       v.published_at
     FROM emergency_numbers en
     JOIN ivr_flows f
       ON f.id = en.ivr_flow_id
      AND f.tenant_id = en.tenant_id
      AND f.deleted_at IS NULL
      AND f.is_active = true
     JOIN ivr_flow_versions v
       ON v.ivr_flow_id = f.id
      AND v.version_number = (
        SELECT MAX(version_number)
        FROM ivr_flow_versions
        WHERE ivr_flow_id = f.id
      )
     WHERE en.number = $1
       AND en.deleted_at IS NULL
       AND en.is_active = true
       AND v.published_at IS NOT NULL`,
    [number]
  );

  if (!row) {
    return res.status(404).json({ error: 'No published IVR flow bound to this number' });
  }

  // Expose the frozen graph with routing metadata — Lua uses this directly
  const graph = typeof row.graph === 'string' ? JSON.parse(row.graph) : row.graph;

  // F-7: every ENS / ERS service the flow names must belong to the number's tenant. One bad reference refuses the
  // whole flow with the same answer as an unbound number (a blanked step could fall back to a session variable).
  const problems = await graphServiceProblems(graph?.nodes, row.tenant_id);
  if (problems.length) {
    for (const p of problems.slice(0, 10)) {
      logger.warn({ module: 'ivr-internal', flow_uuid: row.flow_uuid, version_number: row.version_number,
        number_tenant: row.tenant_id, ...p }, 'IVR flow refused: it names a service that is not this tenant\'s (F-7)');
    }
    return res.status(404).json({ error: 'No published IVR flow bound to this number' });
  }

  // Include tenant_id so Lua can pass it back on recording registration
  res.json({
    tenant_id:      row.tenant_id,
    flow_uuid:      row.flow_uuid,
    flow_name:      row.flow_name,
    number:         row.number,
    number_type:    row.number_type,
    version_uuid:   row.version_uuid,
    version_number: row.version_number,
    published_at:   row.published_at,
    entry_node_id:  graph.entry_node_id,
    // PR-C: the context Transfer steps use, decided here for the number's tenant (never by the flow).
    transfer_context: transferContextFor(row.tenant_id),
    // Menu nodes with a "Reporting" category get call-time report tags (no change otherwise).
    nodes:          withReportTags(graph.nodes, row.flow_name),
  });
});

/**
 * POST /api/v1/internal/ivr/recording/register
 *
 * Called by the Lua executor after a record_message node completes.
 * Resolves tenant_id from the dialed number → emergency_numbers → tenant,
 * then creates (or no-ops on duplicate) a recording row with the correct
 * tenant. Without this call the row would only appear at boot-scan time
 * with tenant_id = NULL (no reliable owner inference from filename alone).
 */
export const registerIvrRecording = asyncHandler(async (req, res) => {
  const { recording_path, number } = req.body ?? {};
  if (!recording_path || typeof recording_path !== 'string') {
    return res.status(400).json({ error: 'recording_path is required' });
  }
  if (!number || typeof number !== 'string') {
    return res.status(400).json({ error: 'number is required' });
  }

  const { rows: [en] } = await query(
    `SELECT tenant_id FROM emergency_numbers
     WHERE number = $1 AND deleted_at IS NULL AND is_active = true
     LIMIT 1`,
    [number.trim()]
  );

  const tenantId = en?.tenant_id ?? null;

  const record = await upsertRecordingStart({
    type:          'IVR',
    recPath:       recording_path,
    tenantId,
    allowFallback: false,
  });

  // Fire-and-forget — extract metadata and close the row; don't block the Lua call
  if (record) {
    closeRecording({ recPath: recording_path }).catch(() => {});
  }

  res.json({ ok: true, tenant_id: tenantId, recording_id: record?.id ?? null });
});

/**
 * POST /api/v1/internal/ivr/queue-eligibility   { "queue": "SAPAPPS@YASREF" }
 *
 * Decide whether a mod_callcenter queue can realistically answer BEFORE the IVR
 * transfers into it. Reuses the shared ESL connection (eslService) and ONLY the
 * three validated read-only global callcenter lists; membership derives from the
 * tier list joined to agent status/state.
 *
 * FAIL CLOSED: any ESL/parse/data error returns reason 'CHECK_ERROR' with
 * eligible=false (HTTP 200 so the Lua node can branch on the reason). The node
 * never performs a transfer itself — it is a decision node only, and the result
 * is a point-in-time snapshot (no agent is reserved).
 */
export const queueEligibility = asyncHandler(async (req, res) => {
  const queue = String(req.body?.queue ?? req.query?.queue ?? '').trim();
  if (!queue) return res.status(400).json({ error: 'queue is required' });
  // Optional queue-full limit from the node (0 / absent = no limit).
  const rawMax = req.body?.max_waiting ?? req.query?.max_waiting;
  const maxWaiting = rawMax === undefined || rawMax === null || rawMax === '' ? 0 : Number(rawMax);
  if (!Number.isInteger(maxWaiting) || maxWaiting < 0 || maxWaiting > 1000) {
    return res.status(400).json({ error: 'max_waiting must be a whole number from 0 to 1000' });
  }

  try {
    const result = await getQueueEligibility(queue, { maxWaiting });
    // Observability (no secrets): queue + reason + the full count breakdown.
    // `detail` (per-agent status/state/tier_state) is in the RESPONSE for
    // diagnostic consumers but intentionally NOT dumped to the log line, to keep
    // logs bounded and free of agent identifiers.
    console.log(`[internal] queue-eligibility queue="${queue}" reason=${result.reason} ` +
      `members=${result.members} logged_in=${result.logged_in} available=${result.available} ` +
      `busy=${result.busy} paused=${result.paused}` +
      (result.max_waiting ? ` waiting=${result.waiting ?? 'unknown'}/${result.max_waiting}` : ''));
    return res.json(result);
  } catch (err) {
    console.error(`[internal] queue-eligibility FAILED queue="${queue}" — fail closed: ${err.message}`);
    // CHECK_ERROR = eligibility could NOT be determined (infra/parse/inconsistent
    // data) — explicitly distinct from an authoritative negative. snapshot.consistent
    // =false signals "inability to determine", never "no agents available".
    return res.json({
      queue, queue_exists: false, members: 0, logged_in: 0,
      available: 0, busy: 0, paused: 0, eligible: false, reason: 'CHECK_ERROR',
      detail: [], detail_truncated: false,
      snapshot: { source: 'callcenter_config {queue,agent,tier} list', atomic: false, consistent: false },
    });
  }
});
