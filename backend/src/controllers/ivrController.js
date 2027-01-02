import { query, withTransaction } from '../db/pool.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { validateGraph } from '../utils/ivrGraphValidator.js';
import { guardMediaReferences, mediaGuardErrorResponse, MediaLockError } from '../services/mediaDependencyService.js';
import { effectiveTenantId, resolveCreateTenant } from '../middleware/tenantScope.js';
import { publicNodeTypes } from '../nodeTypes/registry.js';
import { listSchedules } from '../services/fsccClient.js';
import { syncScheduleUsage } from '../services/scheduleUsageSync.js';
import { logger } from '../infrastructure/index.js';
import { auditIvrLink } from './serviceController.js';
import {
  CreateFlowSchema,
  UpdateFlowSchema,
  PublishFlowSchema,
  BindFlowSchema,
  UnbindFlowSchema,
  GraphSchema,
} from '../validators/ivrValidator.js';

// ── GET /ivr/node-types ────────────────────────────────────────────────────────
// Single source of truth for the IVR Builder's palette + property forms —
// see backend/src/nodeTypes/registry.js. Never leaks Lua handler source.
export const getNodeTypes = asyncHandler(async (req, res) => {
  res.json({ node_types: publicNodeTypes() });
});

// ── GET /ivr/schedules ─────────────────────────────────────────────────────────
// Business-hours schedules for the "Check opening hours" step, read from fs-cc
// (M4c). fs-cc not configured / unreachable → 503 SCHEDULES_UNAVAILABLE; the
// designer keeps the saved choice and says "Schedules unavailable, try again".
export const getSchedules = asyncHandler(async (req, res) => {
  try {
    const schedules = await listSchedules();
    res.json({ schedules });
  } catch (e) {
    logger.warn({ module: 'ivr', cause: e?.reason || e?.name }, 'fs-cc schedules unavailable');
    res.status(503).json({ error: 'SCHEDULES_UNAVAILABLE' });
  }
});

// ── Internal helpers ──────────────────────────────────────────────────────────

// Config/media references in a flow are checked against the tenant that OWNS the flow,
// not the caller: a SUPER_ADMIN editing tenant 1's flow is validated against tenant 1.
// For a non-SUPER_ADMIN the two are always equal (fetchFlow is scoped to their tenant).
// Legacy flows without a tenant keep the previous behaviour (the caller's scope).
export const flowTenantId = (flow, req) => flow.tenant_id ?? effectiveTenantId(req);

async function fetchFlow(flowUuid, tenantId) {
  const { rows } = await query(
    `SELECT f.*,
       md5(f.graph::text) AS draft_hash,
       u1.email AS created_by_email,
       u2.email AS updated_by_email
     FROM ivr_flows f
     LEFT JOIN users u1 ON u1.id = f.created_by
     LEFT JOIN users u2 ON u2.id = f.updated_by
     WHERE f.flow_uuid = $1 AND ($2::int IS NULL OR f.tenant_id = $2) AND f.deleted_at IS NULL`,
    [flowUuid, tenantId]
  );
  return rows[0] || null;
}

async function fetchLatestVersion(flowId) {
  const { rows } = await query(
    `SELECT v.*, u.email AS published_by_email
     FROM ivr_flow_versions v
     LEFT JOIN users u ON u.id = v.published_by
     WHERE v.ivr_flow_id = $1
     ORDER BY v.version_number DESC LIMIT 1`,
    [flowId]
  );
  return rows[0] || null;
}

async function fetchBoundNumbers(flowId) {
  const { rows } = await query(
    `SELECT en.id, en.number, en.type FROM emergency_numbers en
     JOIN ivr_flows f ON f.id = en.ivr_flow_id AND f.tenant_id IS NOT DISTINCT FROM en.tenant_id   -- F-3: only the number's own tenant's service
     WHERE en.ivr_flow_id = $1 AND en.deleted_at IS NULL`,
    [flowId]
  );
  return rows;
}

// ── GET /ivr/flows ────────────────────────────────────────────────────────────

export const listFlows = asyncHandler(async (req, res) => {
  const tenantId = effectiveTenantId(req);
  const { org, search, page = 1, limit = 20 } = req.query;
  const pageNum   = Math.max(1, parseInt(page) || 1);
  const limitNum  = Math.min(100, parseInt(limit) || 20);
  const offset    = (pageNum - 1) * limitNum;

  const conditions = ['($1::int IS NULL OR f.tenant_id = $1)', 'f.deleted_at IS NULL'];
  const params     = [tenantId];

  if (org) {
    params.push(parseInt(org));
    conditions.push(`f.organization_id = $${params.length}`);
  }
  if (search) {
    params.push(`%${search.slice(0, 100)}%`);
    conditions.push(`f.name ILIKE $${params.length}`);
  }

  const where = conditions.join(' AND ');
  params.push(limitNum, offset);
  const limitIdx  = params.length - 1;
  const offsetIdx = params.length;

  const [{ rows: flows }, { rows: [{ total }] }] = await Promise.all([
    query(
      `SELECT f.id, f.flow_uuid, f.name, f.description, f.is_active,
              f.organization_id, f.created_at, f.updated_at,
              o.name AS organization_name,
              (SELECT version_number FROM ivr_flow_versions
               WHERE ivr_flow_id = f.id ORDER BY version_number DESC LIMIT 1) AS latest_version,
              (SELECT published_at FROM ivr_flow_versions
               WHERE ivr_flow_id = f.id ORDER BY version_number DESC LIMIT 1) AS last_published_at,
              (SELECT COUNT(*)::INT FROM emergency_numbers
               WHERE ivr_flow_id = f.id AND deleted_at IS NULL
                 AND tenant_id IS NOT DISTINCT FROM f.tenant_id) AS bound_number_count
       FROM ivr_flows f
       LEFT JOIN organizations o ON o.id = f.organization_id
       WHERE ${where}
       ORDER BY f.updated_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params
    ),
    query(`SELECT COUNT(*)::INT AS total FROM ivr_flows f WHERE ${where}`, params.slice(0, -2)),
  ]);

  res.json({ flows, total, page: pageNum, limit: limitNum });
});

// ── POST /ivr/flows ───────────────────────────────────────────────────────────

export const createFlow = asyncHandler(async (req, res) => {
  const parsed = CreateFlowSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
  }

  const { name, description, organization_id } = parsed.data;
  // SUPER_ADMIN: the selected tenant must exist and be active. Any role: the
  // organization (if given) must belong to the flow's tenant.
  const tenantId = await resolveCreateTenant(req, query, organization_id || null);

  const emptyGraph = JSON.stringify({ entry_node_id: '', nodes: {} });

  const { rows: [flow] } = await query(
    `INSERT INTO ivr_flows (name, description, organization_id, tenant_id, graph, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     RETURNING *`,
    [name, description || null, organization_id || null, tenantId, emptyGraph, req.user.id]
  );

  res.status(201).json({ flow });
});

// ── GET /ivr/flows/:uuid ──────────────────────────────────────────────────────

export const getFlowById = asyncHandler(async (req, res) => {
  const flow = await fetchFlow(req.params.uuid, effectiveTenantId(req));
  if (!flow) return res.status(404).json({ error: 'Flow not found' });

  const [latestVersion, boundNumbers] = await Promise.all([
    fetchLatestVersion(flow.id),
    fetchBoundNumbers(flow.id),
  ]);

  res.json({ flow: { ...flow, latest_version: latestVersion, bound_numbers: boundNumbers } });
});

// ── PUT /ivr/flows/:uuid ──────────────────────────────────────────────────────

// Draft conflict check (KF-26 follow-up). A builder tab saves its whole in-memory
// draft; without this, a tab left open could silently overwrite a newer draft.
// The fingerprint is md5 of the stored jsonb (canonical text), not updated_at,
// because publish/deploy also touch updated_at without changing the draft.
// Locks the row so a concurrent save cannot slip in between check and update.
// Lock order (KF-28): callers take the media filename locks BEFORE this row lock
// (global order, mediaDependencyService.js) — never the other way round.
//
// Replay (KF-29): if the stored draft is exactly the graph being saved now (md5
// of `incomingGraphJson` cast to jsonb — the same way the UPDATE stores it), the
// client's previous save committed but its reply was lost. Not a conflict:
// nothing would be overwritten.
function draftConflictError(cur) {
  const err = new Error('DRAFT_CONFLICT');
  err.draftConflict = {
    error: 'DRAFT_CONFLICT',
    message: 'This draft was changed in another window or by another user since you opened it. '
           + 'Your latest changes here are NOT saved. Reload the latest draft to continue.',
    updated_at: cur.updated_at,
    updated_by_email: cur.updated_by_email || null,
  };
  return err;
}

function flowGoneError() {
  const err = new Error('FLOW_NOT_FOUND');
  err.flowGone = true;
  return err;
}

async function assertDraftUnchanged(tq, flowId, expectedHash, incomingGraphJson = null) {
  const { rows: [cur] } = await tq(
    `SELECT md5(f.graph::text) AS draft_hash,
            md5($2::jsonb::text) AS incoming_hash,
            f.updated_at, u.email AS updated_by_email
       FROM ivr_flows f
       LEFT JOIN users u ON u.id = f.updated_by
      WHERE f.id = $1 AND f.deleted_at IS NULL
      FOR UPDATE OF f`,
    [flowId, incomingGraphJson]
  );
  if (!cur) throw flowGoneError();                                          // soft-deleted meanwhile
  if (cur.draft_hash === expectedHash) return;
  if (cur.incoming_hash && cur.draft_hash === cur.incoming_hash) return;   // replay, not a conflict
  throw draftConflictError(cur);
}

// Deadlock / serialization failure: transient, the transaction was rolled back
// and nothing was written — the client may retry. Never echo the SQL error text.
const DB_RETRY_CODES = new Set(['40P01', '40001']);
function dbRetryResponse(err) {
  return DB_RETRY_CODES.has(err?.code)
    ? { status: 503, body: { error: 'DB_RETRY', message: 'The server was busy. Please try again.' } }
    : null;
}

export const updateFlow = asyncHandler(async (req, res) => {
  const parsed = UpdateFlowSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
  }

  const flow = await fetchFlow(req.params.uuid, effectiveTenantId(req));
  if (!flow) return res.status(404).json({ error: 'Flow not found' });

  const { name, description, graph, is_test_flow, expected_draft_hash } = parsed.data;

  // Structural-only validation on save (skip on empty canvas; DB ID checks run only on publish)
  if (graph && Object.keys(graph.nodes || {}).length > 0) {
    // Only run full structural checks when there are actual nodes to validate.
    // An empty graph (nodes:{}) is accepted — it represents a cleared canvas draft.
    const fullCheck = GraphSchema.safeParse(graph);
    if (fullCheck.success) {
      const result = await validateGraph(graph, flowTenantId(flow, req));
      const dependency = new Set(result.dependencyErrors || []);   // publish-only gates
      const structural = (result.errors || []).filter(e => !dependency.has(e) && !e.includes('not found') && !e.includes('wrong tenant'));
      if (structural.length > 0) {
        return res.status(400).json({ error: 'Graph structure invalid', errors: structural });
      }
    } else {
      // GraphSchema failed. Filter to only truly structural problems (entry_node_id
      // invalid, etc.). Per-node semantic errors ("nodes.<id>: message") are not
      // blocked here — they are surfaced by the Validate endpoint, not autosave.
      const structural = fullCheck.error.issues.map(i => `${i.path.join('.') || 'graph'}: ${i.message}`)
        .filter(e =>
          !e.includes('not found') &&
          !e.includes('wrong tenant') &&
          !e.startsWith('nodes.')  // per-node semantic issues — shown by Validate, not save
        );
      if (structural.length > 0) {
        return res.status(400).json({ error: 'Graph structure invalid', errors: structural });
      }
    }
  }

  const sets   = ['updated_at = now()', 'updated_by = $1'];
  const params = [req.user.id];

  if (name !== undefined)         { params.push(name);                          sets.push(`name = $${params.length}`); }
  if (description !== undefined)  { params.push(description);                   sets.push(`description = $${params.length}`); }
  if (is_test_flow !== undefined) { params.push(is_test_flow);                  sets.push(`is_test_flow = $${params.length}`); }
  // Persist the graph as-is — _layout (node positions) and _viewport (pan/zoom)
  // are canvas state needed to restore the designer view on re-open. The same
  // JSON text feeds the replay check, so both hash exactly what gets stored.
  const graphJson = graph !== undefined ? JSON.stringify(graph) : null;
  if (graph !== undefined) {
    params.push(graphJson);
    sets.push(`graph = $${params.length}`);
  }

  params.push(flow.id);
  const updateSql = `UPDATE ivr_flows SET ${sets.join(', ')} WHERE id = $${params.length} AND deleted_at IS NULL
                     RETURNING *, md5(graph::text) AS draft_hash`;
  let updated;
  try {
    // One transaction, global lock order (KF-28): shared media filename locks
    // first (409 on deleted library media), THEN the flow row lock of the draft
    // conflict check, THEN the UPDATE — check and write stay atomic.
    ({ rows: [updated] } = (graph !== undefined || expected_draft_hash !== undefined)
      ? await withTransaction(async (tq) => {
          if (graph !== undefined) await guardMediaReferences(tq, graph);
          if (expected_draft_hash !== undefined) await assertDraftUnchanged(tq, flow.id, expected_draft_hash, graphJson);
          return tq(updateSql, params);
        })
      : await query(updateSql, params));
  } catch (err) {
    if (err?.draftConflict) return res.status(409).json(err.draftConflict);
    if (err?.flowGone) return res.status(404).json({ error: 'Flow not found' });
    const mapped = mediaGuardErrorResponse(err) || dbRetryResponse(err);
    if (mapped) return res.status(mapped.status).json(mapped.body);
    throw err;
  }
  if (!updated) return res.status(404).json({ error: 'Flow not found' });   // soft-deleted meanwhile

  res.json({ flow: updated });
});

// ── DELETE /ivr/flows/:uuid ───────────────────────────────────────────────────

export const deleteFlow = asyncHandler(async (req, res) => {
  const flow = await fetchFlow(req.params.uuid, effectiveTenantId(req));
  if (!flow) return res.status(404).json({ error: 'Flow not found' });

  await withTransaction(async tq => {
    // Lock the flow first (same order as bindNumber: flow, then numbers), so a parallel bind waits and then sees the
    // flow deleted, and the two can never deadlock.
    await tq(`SELECT id FROM ivr_flows WHERE id = $1 FOR UPDATE`, [flow.id]);
    // Each number that loses this IVR gets a history entry, in the same transaction.
    const { rows: unbound } = await tq(
      `UPDATE emergency_numbers SET ivr_flow_id = NULL
        WHERE ivr_flow_id = $1 AND tenant_id IS NOT DISTINCT FROM $2   -- F-3: only the number's own tenant's service
       RETURNING id, number, type, tenant_id, deleted_at`,
      [flow.id, flow.tenant_id]
    );
    // History only for numbers that still exist (a removed number keeps its last entry, "Removed").
    for (const num of unbound.filter((n) => !n.deleted_at)) {
      await auditIvrLink(tq, req, num, flow.id, null, { reason: 'ivr_flow_deleted' });
    }
    await tq(
      `UPDATE ivr_flows SET deleted_at = now(), updated_by = $1 WHERE id = $2`,
      [req.user.id, flow.id]
    );
  });

  syncScheduleUsage('ivr_delete');   // fail-soft, not awaited (M4c)
  res.json({ message: 'Flow deleted and unbound from all numbers' });
});

// ── POST /ivr/flows/:uuid/validate ───────────────────────────────────────────

export const validateFlow = asyncHandler(async (req, res) => {
  const flow = await fetchFlow(req.params.uuid, effectiveTenantId(req));
  if (!flow) return res.status(404).json({ error: 'Flow not found' });

  // Allow validating a candidate graph without saving it
  const graphToCheck = req.body?.graph ?? flow.graph;
  const result = await validateGraph(graphToCheck, flowTenantId(flow, req));

  res.json(result);
});

// ── POST /ivr/flows/:uuid/publish ─────────────────────────────────────────────

export const publishFlow = asyncHandler(async (req, res) => {
  const parsed = PublishFlowSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
  }

  const flow = await fetchFlow(req.params.uuid, effectiveTenantId(req));
  if (!flow) return res.status(404).json({ error: 'Flow not found' });

  // KF-31: a tab that sends its draft fingerprint publishes only the draft it
  // shows. Early answer here (a stale tab gets 409, not the validation errors of
  // someone else's draft); the authoritative check runs under the row lock below.
  const expectedHash = parsed.data.expected_draft_hash;
  if (expectedHash !== undefined && flow.draft_hash !== expectedHash) {
    return res.status(409).json(draftConflictError(flow).draftConflict);
  }

  // Full validation (all DB checks) must pass before publish
  const result = await validateGraph(flow.graph, flowTenantId(flow, req));
  if (!result.valid) {
    return res.status(400).json({
      error:    'Graph validation failed — fix errors before publishing',
      errors:   result.errors,
      warnings: result.warnings,
    });
  }

  let version;
  try {
  ({ rows: [version] } = await withTransaction(async tq => {
    // Shared media locks FIRST (global order), then the flow row. The graph we
    // validated must be the graph we publish: if it changed meanwhile, retry.
    await guardMediaReferences(tq, flow.graph);
    const { rows: [locked] } = await tq(
      `SELECT f.graph, md5(f.graph::text) AS draft_hash, f.updated_at, u.email AS updated_by_email
         FROM ivr_flows f
         LEFT JOIN users u ON u.id = f.updated_by
        WHERE f.id = $1 AND f.deleted_at IS NULL
        FOR UPDATE OF f`,
      [flow.id]
    );
    if (!locked) throw flowGoneError();                                       // soft-deleted meanwhile
    if (expectedHash !== undefined && locked && locked.draft_hash !== expectedHash) throw draftConflictError(locked);
    if (JSON.stringify(locked?.graph) !== JSON.stringify(flow.graph)) throw new MediaLockError('MEDIA_CHANGED', null);
    const { rows: [{ next_ver }] } = await tq(
      `SELECT COALESCE(MAX(version_number), 0) + 1 AS next_ver
       FROM ivr_flow_versions WHERE ivr_flow_id = $1`,
      [flow.id]
    );
    return tq(
      `INSERT INTO ivr_flow_versions
         (ivr_flow_id, version_number, graph, published_by, published_at, change_notes)
       VALUES ($1, $2, $3, $4, now(), $5)
       RETURNING *,
         (SELECT email FROM users WHERE id = $4) AS published_by_email`,
      [flow.id, next_ver, JSON.stringify(flow.graph), req.user.id, parsed.data.change_notes || null]
    );
  }));
  } catch (err) {
    if (err?.draftConflict) return res.status(409).json(err.draftConflict);
    if (err?.flowGone) return res.status(404).json({ error: 'Flow not found' });
    const mapped = mediaGuardErrorResponse(err) || dbRetryResponse(err);
    if (mapped) return res.status(mapped.status).json(mapped.body);
    throw err;
  }

  syncScheduleUsage('ivr_publish');  // fail-soft, not awaited (M4c)
  res.status(201).json({ version: { ...version, warnings: result.warnings } });
});

// ── GET /ivr/flows/:uuid/versions ─────────────────────────────────────────────

export const listVersions = asyncHandler(async (req, res) => {
  const flow = await fetchFlow(req.params.uuid, effectiveTenantId(req));
  if (!flow) return res.status(404).json({ error: 'Flow not found' });

  const { rows: versions } = await query(
    `SELECT v.id, v.version_uuid, v.version_number, v.published_at, v.change_notes,
            u.email AS published_by_email
     FROM ivr_flow_versions v
     LEFT JOIN users u ON u.id = v.published_by
     WHERE v.ivr_flow_id = $1
     ORDER BY v.version_number DESC`,
    [flow.id]
  );

  res.json({ versions });
});

// ── GET /ivr/flows/:uuid/versions/:vnum ──────────────────────────────────────

export const getVersion = asyncHandler(async (req, res) => {
  const flow = await fetchFlow(req.params.uuid, effectiveTenantId(req));
  if (!flow) return res.status(404).json({ error: 'Flow not found' });

  const vnum = parseInt(req.params.vnum);
  if (!Number.isFinite(vnum)) return res.status(400).json({ error: 'Invalid version number' });

  const { rows: [version] } = await query(
    `SELECT v.*, u.email AS published_by_email
     FROM ivr_flow_versions v
     LEFT JOIN users u ON u.id = v.published_by
     WHERE v.ivr_flow_id = $1 AND v.version_number = $2`,
    [flow.id, vnum]
  );

  if (!version) return res.status(404).json({ error: 'Version not found' });
  res.json({ version });
});

// ── PATCH /ivr/flows/:uuid/bind ───────────────────────────────────────────────

export const bindNumber = asyncHandler(async (req, res) => {
  const parsed = BindFlowSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
  }

  const flow = await fetchFlow(req.params.uuid, effectiveTenantId(req));
  if (!flow) return res.status(404).json({ error: 'Flow not found' });

  // The number must belong to the FLOW's tenant, not the caller's scope: a SUPER_ADMIN
  // under "All Tenants" has no caller tenant, and must never bind one tenant's IVR to
  // another tenant's number. For every other role the two are equal (fetchFlow above).
  const num = await withTransaction(async tq => {
    // The flow may have been deleted since fetchFlow: re-check it inside the transaction (FOR SHARE blocks a parallel delete).
    const { rows: [live] } = await tq(
      `SELECT id FROM ivr_flows WHERE id = $1 AND deleted_at IS NULL FOR SHARE`, [flow.id]);
    if (!live) return 'flow_gone';
    const { rows: [row] } = await tq(
      `SELECT id, number, type, tenant_id, ivr_flow_id FROM emergency_numbers
       WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL
       FOR UPDATE`,
      [parsed.data.emergency_number_id, flow.tenant_id]
    );
    if (!row) return null;
    await tq(
      `UPDATE emergency_numbers SET ivr_flow_id = $1 WHERE id = $2`,
      [flow.id, row.id]
    );
    await auditIvrLink(tq, req, row, row.ivr_flow_id, flow.id);
    return row;
  });
  if (num === 'flow_gone') return res.status(404).json({ error: 'Flow not found' });
  if (!num) return res.status(404).json({ error: 'Emergency number not found' });

  res.json({ message: `Number ${num.number} bound to flow "${flow.name}"`,
    number: { id: num.id, number: num.number, type: num.type } });
});

// ── PATCH /ivr/flows/:uuid/unbind ────────────────────────────────────────────

export const unbindNumber = asyncHandler(async (req, res) => {
  const parsed = UnbindFlowSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
  }

  const flow = await fetchFlow(req.params.uuid, effectiveTenantId(req));
  if (!flow) return res.status(404).json({ error: 'Flow not found' });

  // Scoped to the FLOW's tenant (see bindNumber).
  const num = await withTransaction(async tq => {
    const { rows: [row] } = await tq(
      `UPDATE emergency_numbers SET ivr_flow_id = NULL
       WHERE id = $1 AND ivr_flow_id = $2 AND tenant_id IS NOT DISTINCT FROM $3
       RETURNING id, number, type, tenant_id`,
      [parsed.data.emergency_number_id, flow.id, flow.tenant_id]
    );
    if (row) await auditIvrLink(tq, req, row, flow.id, null);
    return row;
  });

  if (!num) return res.status(404).json({ error: 'Number not bound to this flow' });
  res.json({ message: `Number ${num.number} unbound`, number: { id: num.id, number: num.number } });
});
