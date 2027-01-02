/**
 * Service Registry Controller
 *
 * emergency_numbers is the single source of truth for all
 * registered service numbers (ENS, ERS, IVR, REJOIN, OPEN_ACCESS).
 * This controller handles CRUD for that table plus the unified
 * internal Lua lookup endpoint.
 */
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { writeAudit } from '../services/fsServerService.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { effectiveTenantId, requireTenantForWrite } from '../middleware/tenantScope.js';
import { logCrossTenantLink } from '../services/tenantLink.js';

const emptyToNull = z.preprocess(v => (v === '' ? null : v), z.string().nullable().optional());

const ServiceSchema = z.object({
  // Dial digits, or a SIP user part. Reaches the dialplan, so no pattern characters.
  number:               z.string().regex(/^[+0-9*#A-Za-z_-]{1,32}$/, 'Number may contain digits, letters, + * # _ and - only'),
  type:                 z.enum(['ENS', 'ERS', 'IVR', 'REJOIN', 'OPEN_ACCESS']),
  organization_id:      z.number().int().positive().optional().nullable(),
  ens_configuration_id: z.number().int().positive().optional().nullable(),
  ers_configuration_id: z.number().int().positive().optional().nullable(),
  ivr_flow_id:          z.number().int().positive().optional().nullable(),
  service_name:         emptyToNull,
  description:          emptyToNull,
  icon:                 z.string().max(50).default('shield-alert'),
  color:                z.string().max(20).default('red'),
  sort_order:           z.number().int().default(0),
  is_active:            z.boolean().default(true),
});

const ServicePatchSchema = ServiceSchema.partial();

// ── List all services ─────────────────────────────────────────────────────────

export const listServices = asyncHandler(async (req, res) => {
  const orgId    = req.query.organization_id || null;
  const type     = req.query.type || null;
  const tenantId = effectiveTenantId(req);

  const { rows } = await query(
    `SELECT
       en.id,
       en.number           AS trigger_number,
       en.type             AS service_type,
       en.service_name,
       en.description,
       en.icon,
       en.color,
       en.sort_order,
       en.is_active,
       en.organization_id,
       -- F-3: a link id is shown only when the service belongs to the number's tenant (deleted services unchanged)
       CASE WHEN (SELECT x.tenant_id FROM ens_configurations x WHERE x.id = en.ens_configuration_id) IS NOT DISTINCT FROM en.tenant_id
            THEN en.ens_configuration_id END AS ens_configuration_id,
       CASE WHEN (SELECT x.tenant_id FROM ers_configurations x WHERE x.id = en.ers_configuration_id) IS NOT DISTINCT FROM en.tenant_id
            THEN en.ers_configuration_id END AS ers_configuration_id,
       CASE WHEN (SELECT x.tenant_id FROM ivr_flows x WHERE x.id = en.ivr_flow_id) IS NOT DISTINCT FROM en.tenant_id
            THEN en.ivr_flow_id END AS ivr_flow_id,
       o.name              AS organization_name,
       -- ENS
       ec.id               AS ens_config_id,
       ec.name             AS ens_config_name,
       ec.max_concurrent_calls,
       ec.calls_per_second,
       ec.max_attempts,
       ec.adaptive_throttling,
       ec.campaign_priority,
       (SELECT COUNT(*)::INT FROM ens_campaigns cam
        WHERE cam.ens_configuration_id = ec.id
          AND cam.status IN ('queued','running')) AS active_campaigns,
       -- ERS
       ers.id              AS ers_config_id,
       ers.name            AS ers_config_name,
       ers.max_concurrent_conferences,
       ers.queue_enabled,
       ers.primary_bridge_number,
       ers.secondary_bridge_number,
       (SELECT COUNT(*)::INT FROM ers_incidents i
        WHERE i.ers_configuration_id = ers.id AND i.status = 'ACTIVE') AS active_incidents,
       (SELECT COUNT(*)::INT FROM ers_queues q
        WHERE q.ers_configuration_id = ers.id AND q.status = 'QUEUED') AS queued_ers,
       en.created_at,
       en.updated_at
     FROM emergency_numbers en
     LEFT JOIN organizations o    ON o.id  = en.organization_id
     LEFT JOIN ens_configurations ec  ON ec.id  = en.ens_configuration_id AND ec.deleted_at IS NULL
                                     AND ec.tenant_id  IS NOT DISTINCT FROM en.tenant_id   -- F-3: only the number's own tenant's service
     LEFT JOIN ers_configurations ers ON ers.id = en.ers_configuration_id AND ers.deleted_at IS NULL
                                     AND ers.tenant_id IS NOT DISTINCT FROM en.tenant_id
     WHERE en.deleted_at IS NULL
       AND ($3::int IS NULL OR en.tenant_id = $3)
       AND ($1::int  IS NULL OR en.organization_id = $1)
       AND ($2::text IS NULL OR en.type = $2)
     ORDER BY en.sort_order ASC, en.type, en.number`,
    [orgId, type, tenantId]
  );

  res.json({ services: rows, total: rows.length });
});

// ── Get single service ────────────────────────────────────────────────────────

export const getService = asyncHandler(async (req, res) => {
  const tenantId = effectiveTenantId(req);
  const { rows: [row] } = await query(
    // F-3: the three link columns after en.* replace en.*'s own (node-pg keeps the last column of a name)
    `SELECT en.*,
       CASE WHEN (SELECT x.tenant_id FROM ens_configurations x WHERE x.id = en.ens_configuration_id) IS NOT DISTINCT FROM en.tenant_id
            THEN en.ens_configuration_id END AS ens_configuration_id,
       CASE WHEN (SELECT x.tenant_id FROM ers_configurations x WHERE x.id = en.ers_configuration_id) IS NOT DISTINCT FROM en.tenant_id
            THEN en.ers_configuration_id END AS ers_configuration_id,
       CASE WHEN (SELECT x.tenant_id FROM ivr_flows x WHERE x.id = en.ivr_flow_id) IS NOT DISTINCT FROM en.tenant_id
            THEN en.ivr_flow_id END AS ivr_flow_id,
       o.name AS organization_name,
       ec.id AS ens_config_id, ec.name AS ens_config_name,
       ec.max_concurrent_calls, ec.calls_per_second,
       ec.max_attempts, ec.retry_interval_sec, ec.adaptive_throttling,
       ec.campaign_priority, ec.campaign_timeout_min, ec.sip_gateway, ec.blast_clid AS sip_caller_id,
       ers.id AS ers_config_id, ers.name AS ers_config_name,
       ers.max_concurrent_conferences, ers.queue_enabled,
       ers.primary_bridge_number, ers.secondary_bridge_number, ers.conference_profile
     FROM emergency_numbers en
     LEFT JOIN organizations o    ON o.id  = en.organization_id
     LEFT JOIN ens_configurations ec  ON ec.id  = en.ens_configuration_id AND ec.deleted_at IS NULL
                                     AND ec.tenant_id  IS NOT DISTINCT FROM en.tenant_id   -- F-3: only the number's own tenant's service
     LEFT JOIN ers_configurations ers ON ers.id = en.ers_configuration_id AND ers.deleted_at IS NULL
                                     AND ers.tenant_id IS NOT DISTINCT FROM en.tenant_id
     WHERE en.id = $1 AND en.deleted_at IS NULL
       AND ($2::int IS NULL OR en.tenant_id = $2)`,
    [req.params.id, tenantId]
  );
  if (!row) return res.status(404).json({ error: 'Service not found' });
  res.json(row);
});

// ── Ownership check helper ────────────────────────────────────────────────────
// Verifies that a referenced configuration row belongs to the caller's
// authorized tenant. SUPER_ADMIN in global mode (tenantId = null) bypasses
// the check — they are operating across all tenants intentionally.
async function assertConfigOwnership(table, id, tenantId, label, q = query) {
  const { rows: [row] } = await q(
    `SELECT tenant_id FROM ${table} WHERE id = $1 AND deleted_at IS NULL`,
    [id]
  );
  if (!row) return { notFound: true, label };
  if (tenantId !== null && row.tenant_id !== tenantId) {
    return { forbidden: true, label };
  }
  return { ok: true };
}

// ── Create service (emergency number) ────────────────────────────────────────

// ── Number history (audit) ────────────────────────────────────────────────────
// Every add / change / switch / remove / revive of a number writes one audit_logs row in the same transaction, with the
// number's tenant, so each tenant admin sees only their own history on the Audit page and in the Numbers panel.
const TRACKED = ['number', 'type', 'description', 'service_name', 'is_active', 'organization_id',
  'ivr_flow_id', 'ens_configuration_id', 'ers_configuration_id'];
const LINK_TABLES = { ivr_flow_id: 'ivr_flows', ens_configuration_id: 'ens_configurations', ers_configuration_id: 'ers_configurations' };

const same = (a, b) => (a == null ? null : String(a)) === (b == null ? null : String(b));
const settingsOf = (row) => Object.fromEntries(TRACKED.map((k) => [k, row?.[k] ?? null]));

/**
 * Fields that differ, as { field: [old, new] }; destination links carry their names so the history reads well. Names
 * are read only from the number's own tenant: an old cross-tenant link shows its id, never another tenant's name.
 * Sequential queries: one transaction client.
 */
async function changesOf(tq, before, after) {
  const out = {};
  for (const k of TRACKED) {
    if (same(before?.[k], after?.[k])) continue;
    out[k] = [before?.[k] ?? null, after?.[k] ?? null];
  }
  const tenant = after?.tenant_id ?? before?.tenant_id ?? null;
  for (const k of Object.keys(LINK_TABLES)) {
    if (!out[k]) continue;
    const sides = [];
    for (const id of out[k]) {
      if (id == null) { sides.push(null); continue; }
      const { rows: [r] } = await tq(
        `SELECT name FROM ${LINK_TABLES[k]} WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2`, [id, tenant]);
      sides.push({ id: String(id), name: r?.name ?? null });
    }
    out[k] = sides;
  }
  return out;
}

// `type` is the number's type after the change, so the history can name the kind of destination even when only the
// destination itself changed (IVR A → IVR B).
const auditNumber = (tq, req, action, row, details = {}) =>
  writeAudit(tq, req.user?.id, action, 'emergency_number', row.id, { number: row.number, type: row.type, ...details }, row.tenant_id);

/**
 * History entry for an IVR link changed outside the Numbers page (IVR builder bind / unbind, IVR flow deleted), in the
 * caller's transaction. `num` needs id, number, type, tenant_id. No entry when the link did not change.
 */
export async function auditIvrLink(tq, req, num, beforeFlowId, afterFlowId, extra = {}) {
  if (same(beforeFlowId, afterFlowId)) return;
  const changes = await changesOf(tq, { ivr_flow_id: beforeFlowId, tenant_id: num.tenant_id },
    { ivr_flow_id: afterFlowId, tenant_id: num.tenant_id });
  await auditNumber(tq, req, 'number.changed', num, { changes, ...extra });
}

export const createService = asyncHandler(async (req, res) => {
  const d = ServiceSchema.parse(req.body);

  // Authoritative tenant: requireTenantForWrite is the single source of truth.
  // ADMIN always gets req.user.tenantId (JWT). SUPER_ADMIN must supply an
  // explicit tenant selection or receives HTTP 400.
  // organization_id is never used to derive or override the caller's tenant.
  const tenantId = requireTenantForWrite(req);

  // If an organization is supplied, it must belong to the authorized tenant.
  if (d.organization_id) {
    const { rows: [org] } = await query(
      `SELECT tenant_id FROM organizations WHERE id = $1 AND deleted_at IS NULL`,
      [d.organization_id]
    );
    if (!org) return res.status(404).json({ error: 'Organization not found' });
    if (org.tenant_id !== tenantId) {
      return res.status(403).json({ error: 'Organization does not belong to the authorized tenant' });
    }
  }

  // Each referenced configuration must belong to the authorized tenant.
  // This prevents an ADMIN from linking another tenant's ENS/ERS/IVR config,
  // which would route FreeSWITCH calls through a foreign tenant's configuration.
  if (d.ens_configuration_id) {
    const r = await assertConfigOwnership('ens_configurations', d.ens_configuration_id, tenantId, 'ENS configuration');
    if (r.notFound)  return res.status(404).json({ error: 'ENS configuration not found' });
    if (r.forbidden) return res.status(403).json({ error: 'ENS configuration does not belong to the authorized tenant' });
  }
  if (d.ers_configuration_id) {
    const r = await assertConfigOwnership('ers_configurations', d.ers_configuration_id, tenantId, 'ERS configuration');
    if (r.notFound)  return res.status(404).json({ error: 'ERS configuration not found' });
    if (r.forbidden) return res.status(403).json({ error: 'ERS configuration does not belong to the authorized tenant' });
  }
  if (d.ivr_flow_id) {
    const r = await assertConfigOwnership('ivr_flows', d.ivr_flow_id, tenantId, 'IVR flow');
    if (r.notFound)  return res.status(404).json({ error: 'IVR flow not found' });
    if (r.forbidden) return res.status(403).json({ error: 'IVR flow does not belong to the authorized tenant' });
  }

  const values = [
    d.number, d.type, d.organization_id ?? null, tenantId,
    d.ens_configuration_id ?? null,
    d.ers_configuration_id ?? null,
    d.ivr_flow_id ?? null,
    d.service_name, d.description, d.icon, d.color, d.sort_order, d.is_active,
  ];
  // The base schema keeps number UNIQUE over all rows, removed ones included. A number this tenant removed earlier is
  // brought back with the new settings (same id), so Remove then Add works. Another tenant's removed number stays a 409.
  // The change and its history entry are one transaction; the revived record's previous settings go into the history.
  const row = await withTransaction(async (tq) => {
    const { rows: [old] } = await tq(
      `SELECT * FROM emergency_numbers WHERE number = $1 AND tenant_id = $2 AND deleted_at IS NOT NULL
        ORDER BY deleted_at DESC LIMIT 1 FOR UPDATE`, [d.number, tenantId]);
    if (old) {
      const { rows: [revived] } = await tq(
        `UPDATE emergency_numbers SET
           type = $2, organization_id = $3, ens_configuration_id = $5, ers_configuration_id = $6, ivr_flow_id = $7,
           service_name = $8, description = $9, icon = $10, color = $11, sort_order = $12, is_active = $13,
           deleted_at = NULL, updated_at = now()
         WHERE id = $14 AND tenant_id = $4
           AND deleted_at IS NOT NULL            -- two adds at once: the second falls through to INSERT and gets 409
           AND NOT EXISTS (SELECT 1 FROM emergency_numbers WHERE number = $1 AND type = $2 AND deleted_at IS NULL)
         RETURNING *`,
        [...values, old.id]
      );
      if (revived) {
        await auditNumber(tq, req, 'number.revived', revived,
          { previous: settingsOf(old), changes: await changesOf(tq, old, revived) });
        return revived;
      }
    }
    const { rows: [added] } = await tq(
      `INSERT INTO emergency_numbers (
         number, type, organization_id, tenant_id,
         ens_configuration_id, ers_configuration_id, ivr_flow_id,
         service_name, description, icon, color, sort_order, is_active
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      values
    );
    await auditNumber(tq, req, 'number.added', added, { changes: await changesOf(tq, null, added) });
    return added;
  });
  res.status(201).json(row);
});

// ── Update service ────────────────────────────────────────────────────────────

// Which destination link each number type uses. Only that one is kept when the type changes: the deployment builds an
// IVR rule for ANY number that still has an ivr_flow_id, so a stale link would keep routing calls to the old IVR.
const LINK_OF_TYPE = { IVR: 'ivr_flow_id', ENS: 'ens_configuration_id', ERS: 'ers_configuration_id',
  REJOIN: 'ers_configuration_id', OPEN_ACCESS: 'ers_configuration_id' };
const LINKS = ['ivr_flow_id', 'ens_configuration_id', 'ers_configuration_id'];

export const updateServiceMeta = asyncHandler(async (req, res) => {
  const d = ServicePatchSchema.parse(req.body);
  const tenantId = effectiveTenantId(req);

  // One transaction with the row locked: the links are computed from the current row and written whole, so a
  // concurrent change must not be overwritten with stale values.
  const out = await withTransaction(async (tq) => {
    const { rows: [current] } = await tq(
      `SELECT * FROM emergency_numbers WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR tenant_id = $2) FOR UPDATE`,
      [req.params.id, tenantId]
    );
    if (!current) return { status: 404, body: { error: 'Service not found' } };
    // tenant_id on the record is immutable after creation. References are checked against the NUMBER's tenant, so a
    // SUPER_ADMIN in All Tenants mode cannot link tenant A's number to tenant B's configuration either.
    const owner = current.tenant_id ?? tenantId;

    if (d.organization_id != null) {
      const { rows: [org] } = await tq(`SELECT tenant_id FROM organizations WHERE id = $1 AND deleted_at IS NULL`, [d.organization_id]);
      if (!org) return { status: 404, body: { error: 'Organization not found' } };
      if (owner !== null && org.tenant_id !== owner) return { status: 403, body: { error: 'Organization does not belong to the authorized tenant' } };
    }
    for (const [field, table, label] of [['ens_configuration_id', 'ens_configurations', 'ENS configuration'],
      ['ers_configuration_id', 'ers_configurations', 'ERS configuration'], ['ivr_flow_id', 'ivr_flows', 'IVR flow']]) {
      if (d[field] == null) continue;
      const r = await assertConfigOwnership(table, d[field], owner, label, tq);   // same client as the locked row
      if (r.notFound)  return { status: 404, body: { error: `${label} not found` } };
      if (r.forbidden) return { status: 403, body: { error: `${label} does not belong to the authorized tenant` } };
    }

    // Destination links: a value in the body wins (an explicit null unlinks). When the type really changes, the links
    // the new type does not use are cleared even if the body repeats them (the Service Registry form sends hidden old
    // values back). Without a type change nothing else is cleared: ERS numbers answered by an IVR keep both links.
    const type = d.type ?? current.type;
    const links = Object.fromEntries(LINKS.map((k) => [k, d[k] !== undefined ? d[k] : current[k]]));
    if (d.type && d.type !== current.type) {
      for (const k of LINKS) if (k !== LINK_OF_TYPE[type]) links[k] = null;
    }

    const { rows: [row] } = await tq(
      `UPDATE emergency_numbers SET
         number                = COALESCE($2,  number),
         type                  = COALESCE($3,  type),
         organization_id       = COALESCE($4,  organization_id),
         ens_configuration_id  = $5,
         ers_configuration_id  = $6,
         ivr_flow_id           = $7,
         service_name          = COALESCE($8,  service_name),
         description           = $9,
         icon                  = COALESCE($10, icon),
         color                 = COALESCE($11, color),
         sort_order            = COALESCE($12, sort_order),
         is_active             = COALESCE($13, is_active),
         updated_at            = now()
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING *`,
      [
        req.params.id,
        d.number, d.type, d.organization_id,
        links.ens_configuration_id, links.ers_configuration_id, links.ivr_flow_id,
        d.service_name, d.description !== undefined ? d.description : current.description, d.icon, d.color, d.sort_order, d.is_active,
      ]
    );
    // History: nothing changed → no entry; only the on/off switch → switched_on / switched_off; anything else → changed.
    const changes = await changesOf(tq, current, row);
    const keys = Object.keys(changes);
    if (keys.length === 1 && keys[0] === 'is_active') {
      await auditNumber(tq, req, row.is_active ? 'number.switched_on' : 'number.switched_off', row);
    } else if (keys.length) {
      await auditNumber(tq, req, 'number.changed', row, { changes });
    }
    return { status: 200, body: row };
  });
  res.status(out.status).json(out.body);
});

// ── Delete service ────────────────────────────────────────────────────────────

export const deleteService = asyncHandler(async (req, res) => {
  const tenantId = effectiveTenantId(req);
  const removed = await withTransaction(async (tq) => {
    const { rows: [row] } = await tq(
      `UPDATE emergency_numbers SET deleted_at = now(), updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL
         AND ($2::int IS NULL OR tenant_id = $2)
       RETURNING *`,
      [req.params.id, tenantId]
    );
    if (row) await auditNumber(tq, req, 'number.removed', row, { previous: settingsOf(row) });
    return row;
  });
  if (!removed) return res.status(404).json({ error: 'Service not found' });
  res.status(204).end();
});

// ── Unified Lua lookup — GET /internal/services/:number ───────────────────────
// Single endpoint Lua calls after dialing any number.
// Returns service_type + full configuration for that number.

export const internalServiceLookup = asyncHandler(async (req, res) => {
  const number = String(req.params.number || req.query.number || '').trim();
  if (!number) return res.status(400).json({ success: false, error: 'number required' });

  const { rows: [en] } = await query(
    `SELECT en.id, en.type AS service_type, en.service_name,
            ec.id AS ens_configuration_id, ers.id AS ers_configuration_id, f.id AS ivr_flow_id,
            en.organization_id, en.is_active
     FROM emergency_numbers en
     -- F-3: a service id is returned only when the service belongs to the number's tenant
     LEFT JOIN ens_configurations ec  ON ec.id  = en.ens_configuration_id AND ec.tenant_id  IS NOT DISTINCT FROM en.tenant_id
     LEFT JOIN ers_configurations ers ON ers.id = en.ers_configuration_id AND ers.tenant_id IS NOT DISTINCT FROM en.tenant_id
     LEFT JOIN ivr_flows          f   ON f.id   = en.ivr_flow_id          AND f.tenant_id   IS NOT DISTINCT FROM en.tenant_id
     WHERE en.number = $1 AND en.deleted_at IS NULL AND en.is_active = true
     LIMIT 1`,
    [number]
  );

  if (!en) return res.status(404).json({ success: false, error: 'Service number not found' });
  if (!en.ens_configuration_id && !en.ers_configuration_id && !en.ivr_flow_id) {
    for (const kind of ['ivr', 'ens', 'ers']) await logCrossTenantLink(kind, number, 'service-lookup');
  }

  // Return lightweight routing info — Lua then calls the type-specific endpoint
  // for the full config. This avoids a mega-query for every service type.
  res.json({
    success:      true,
    service_type: en.service_type,
    service_name: en.service_name,
    number,
    ens_configuration_id: en.ens_configuration_id,
    ers_configuration_id: en.ers_configuration_id,
    ivr_flow_id:          en.ivr_flow_id,
    organization_id:      en.organization_id,
  });
});
