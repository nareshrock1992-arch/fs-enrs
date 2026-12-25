import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { effectiveTenantId, requireTenantForWrite, validateTargetTenant } from '../middleware/tenantScope.js';
import { deployGateway } from '../services/gatewayDeployment.js';
import { GATEWAY_NAME_LOCK_SQL } from '../services/gatewayRuntime.js';
import { removeGatewaySafely, CLEANUP_FILE_LEFT } from '../services/gatewayRemoval.js';
import { encryptGatewayPassword, canEncryptGatewayPasswords, KEY_MISSING_SAVE_MESSAGE } from '../services/gatewayPassword.js';
import { writeAudit } from '../services/fsServerService.js';

const emptyToNull = z.preprocess(v => (v === '' ? null : v), z.string().nullable().optional());

const GatewaySchema = z.object({
  name:                z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/, 'name must be alphanumeric/underscore/hyphen (used as the SIPCommunication gateway name)')
                         .refine(n => !/^_all_$/i.test(n), '"_all_" is reserved by FreeSWITCH (it means every gateway); choose another name'),
  type:                z.enum(['avaya', 'cisco', 'generic_sip', 'other']).default('generic_sip'),
  host:                z.string().min(1).max(255),
  port:                z.number().int().min(1).max(65535).default(5060),
  username:            emptyToNull,
  password:            emptyToNull,
  register:            z.boolean().default(true),
  caller_id_in_from:   z.boolean().default(false),
  is_default_outbound: z.boolean().default(false),
  is_active:           z.boolean().default(true),
  sip_domain:          emptyToNull,
});

// Columns returned to the UI. The password is NEVER returned (0-G1, G4b); the UI only
// needs to know whether one is stored.
const PUBLIC_COLUMNS = `id, tenant_id, name, type, host, port, username, register,
  caller_id_in_from, sip_domain, is_default_outbound, is_active,
  last_deployed_at, last_deployment_status, deploy_state, deploy_message, created_at, updated_at,
  (password IS NOT NULL AND password <> '') AS password_set`;

// Serialise "default outbound" changes per tenant with a transaction-scoped advisory lock,
// so two parallel requests cannot leave two defaults — also when the tenant has no gateway
// row yet to lock (two parallel creates). Released automatically at COMMIT/ROLLBACK.
const lockTenantGateways = (tq, tenantId) => tq(
  `SELECT pg_advisory_xact_lock(hashtext('fs-enrs:sip_gateways:default_outbound'), $1)`,
  [tenantId]
);

const GATEWAY_ADMIN_ROLES = new Set(['ADMIN', 'SUPER_ADMIN']);

const apiError = (status, code, message, extra = {}) =>
  Object.assign(new Error(message), { status, httpBody: { error: message, code, ...extra } });

// Migration 055 (owner decision 5): a gateway name is a FreeSWITCH runtime name, one per server across
// all tenants (case-insensitive). The database is the authority; this check only gives a clear answer.
// The answer never says which tenant holds the name.
const NAME_TAKEN_MESSAGE =
  'This gateway name is already used on this FreeSWITCH server. Choose another name.';
const nameTaken = () => apiError(409, 'GATEWAY_NAME_TAKEN', NAME_TAKEN_MESSAGE);
const NAME_CONSTRAINTS = new Set([
  'sip_gateways_runtime_name_unique',   // 23505: another active gateway has this name
  'sip_gateways_runtime_name_owner',    // 23P01: another tenant holds this name (active or deleted but deployed)
  'sip_gateways_active_name_unique',    // 23505: same tenant, same name (046)
]);
export const isNameConflict = (err) =>
  (err?.code === '23505' || err?.code === '23P01') && NAME_CONSTRAINTS.has(err?.constraint);

// 0-G2 Stage A: a new trunk password is stored encrypted (password_enc) next to the plain column, so it
// needs the key. Without the key the save is refused before anything is written; a save without a password
// change needs no key.
function requireKeyForPassword(d) {
  if (d.password != null && !canEncryptGatewayPasswords()) {
    throw apiError(400, 'GATEWAY_KEY_MISSING', KEY_MISSING_SAVE_MESSAGE);
  }
}

// Audit: that the password changed — never the value (plan §5).
const auditPasswordChanged = (tq, req, row) => writeAudit(tq, req.user?.id, 'gateway.password_changed', 'sip_gateway',
  row.id, { gateway: row.name, password_changed: true }, row.tenant_id);

// GET /api/v1/gateways
export const listGateways = asyncHandler(async (req, res) => {
  const tenantId = effectiveTenantId(req);
  const { rows } = await query(
    `SELECT ${PUBLIC_COLUMNS}
     FROM sip_gateways
     WHERE ($1::int IS NULL OR tenant_id = $1) AND deleted_at IS NULL
     ORDER BY name`,
    [tenantId]
  );
  // Review S-L3: deploy_message is for the admins who deploy (it can hold FreeSWITCH detail); every other
  // role of the tenant (ENS/ERS pickers) gets null.
  if (!GATEWAY_ADMIN_ROLES.has(req.user?.role)) for (const r of rows) r.deploy_message = null;
  res.json({ gateways: rows });
});

// POST /api/v1/gateways
export const createGateway = asyncHandler(async (req, res) => {
  const d = GatewaySchema.parse(req.body);
  const tenantId = requireTenantForWrite(req);
  requireKeyForPassword(d);

  const gw = await withTransaction(async tq => {
    if (req.user?.role === 'SUPER_ADMIN') await validateTargetTenant(tq, tenantId);
    if (d.is_default_outbound) {
      await lockTenantGateways(tq, tenantId);
      await tq(`UPDATE sip_gateways SET is_default_outbound = false
                WHERE tenant_id = $1 AND is_default_outbound = true AND deleted_at IS NULL`, [tenantId]);
    }
    // Held = an active gateway of any tenant, or another tenant's deleted gateway whose file may still
    // run on FreeSWITCH (deployed, not yet released by D-2). The tenant's own deleted gateways do not
    // block re-creating the name.
    const { rows: [held] } = await tq(
      `SELECT 1 FROM sip_gateways
        WHERE name_key = lower($1::text COLLATE "C")
          AND (deleted_at IS NULL
               OR (tenant_id IS DISTINCT FROM $2 AND last_deployed_at IS NOT NULL AND runtime_released_at IS NULL))
        LIMIT 1`,
      [d.name, tenantId]
    );
    if (held) throw nameTaken();
    try {
      const { rows: [row] } = await tq(
        `INSERT INTO sip_gateways
           (tenant_id, name, type, host, port, username, password, register,
            caller_id_in_from, sip_domain, is_default_outbound, is_active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING ${PUBLIC_COLUMNS}`,
        [tenantId, d.name, d.type, d.host, d.port, d.username, d.password,
         d.register, d.caller_id_in_from, d.sip_domain ?? null,
         d.is_default_outbound, d.is_active]
      );
      if (d.password != null) {
        // The associated data names the row id, known only now: same transaction, so never a row
        // with a password but without its encrypted copy.
        await tq(`UPDATE sip_gateways SET password_enc = $2 WHERE id = $1`,
          [row.id, encryptGatewayPassword(d.password, row)]);
        await auditPasswordChanged(tq, req, row);
      }
      return row;
    } catch (err) {
      // A parallel create won the name between the check and the INSERT: the database refused it.
      if (isNameConflict(err)) throw nameTaken();
      throw err;
    }
  });

  res.status(201).json(gw);
});

// PUT /api/v1/gateways/:id
//
// The gateway name is fixed after create (0-G1, G19): it is the FreeSWITCH gateway name
// that ENS/ERS configurations and campaigns store and dial (sofia/gateway/<name>/...).
// Sending the current name again is accepted (the edit form does); any other name is refused.
//
// "Default outbound" is one gateway per tenant. Setting it clears the flag only on the
// other gateways of the SAME tenant as this gateway (0-G1, G20). A SUPER_ADMIN must have a
// target tenant selected for that change; with "All Tenants" it is refused, so another
// tenant's default can never be cleared by accident.
export const updateGateway = asyncHandler(async (req, res) => {
  const d = GatewaySchema.partial().parse(req.body);
  const tenantId = effectiveTenantId(req);
  requireKeyForPassword(d);

  const gw = await withTransaction(async tq => {
    // Read first without a lock (to learn the tenant), then lock in one fixed order:
    // a "default outbound" change takes the tenant lock first, then this row. Never
    // "own row first, then the tenant" — that order deadlocks when two gateways of one
    // tenant are made default at the same time.
    const { rows: [current] } = await tq(
      `SELECT id, tenant_id, name, is_default_outbound FROM sip_gateways
       WHERE id = $1 AND ($2::int IS NULL OR tenant_id = $2) AND deleted_at IS NULL`,
      [req.params.id, tenantId]
    );
    if (!current) return null;

    if (d.name !== undefined && d.name !== current.name) {
      throw apiError(400, 'GATEWAY_NAME_IMMUTABLE',
        `The gateway name cannot be changed after it is created. Emergency services dial this gateway by its name "${current.name}". To use a different name, add a new gateway.`);
    }

    // The edit form always sends the flag back. Re-sending "default" for a gateway that is
    // already its tenant's default changes nothing, so it needs no tenant and no lock.
    const makesDefault = d.is_default_outbound === true && !current.is_default_outbound;

    if (makesDefault) {
      if (req.user?.role === 'SUPER_ADMIN' && tenantId === null) {
        throw apiError(400, 'TENANT_REQUIRED_FOR_DEFAULT',
          'Select the tenant first. The default outbound gateway is set per tenant, so this change needs a selected tenant.');
      }
      if (current.tenant_id !== null) {
        await lockTenantGateways(tq, current.tenant_id);
      }
    }

    const { rows: [locked] } = await tq(
      `SELECT id, is_default_outbound, password FROM sip_gateways WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [current.id]
    );
    if (!locked) return null;   // deleted meanwhile

    // "Not default" is written only as a real switch-off: the gateway was the default when
    // this request read it and still is now (under the row lock). Otherwise a stale form's
    // "false" could undo another admin's "make default" and leave the tenant without one.
    const switchesOff = d.is_default_outbound === false
      && current.is_default_outbound === true && locked.is_default_outbound === true;

    if (makesDefault && current.tenant_id !== null) {
      await tq(
        `UPDATE sip_gateways SET is_default_outbound = false, updated_at = now()
         WHERE tenant_id = $1 AND id != $2 AND is_default_outbound = true AND deleted_at IS NULL`,
        [current.tenant_id, current.id]
      );
    }

    const { rows: [row] } = await tq(
      `UPDATE sip_gateways SET
         type                = COALESCE($2,  type),
         host                = COALESCE($3,  host),
         port                = COALESCE($4,  port),
         username            = COALESCE($5,  username),
         password            = COALESCE($6,  password),
         register            = COALESCE($7,  register),
         caller_id_in_from   = COALESCE($8,  caller_id_in_from),
         sip_domain          = CASE WHEN $12::boolean THEN $9 ELSE sip_domain END,
         is_default_outbound = COALESCE($10, is_default_outbound),
         is_active           = COALESCE($11, is_active),
         password_enc        = COALESCE($13, password_enc),
         updated_at          = now()
       WHERE id = $1
       RETURNING ${PUBLIC_COLUMNS}`,
      [current.id, d.type, d.host, d.port, d.username,
       d.password, d.register, d.caller_id_in_from, d.sip_domain,
       // true only when this request makes it the default (under the tenant lock); false only
       // for a real switch-off; anything else keeps the stored value, so a re-sent or stale
       // flag can never undo a parallel change of the default
       makesDefault ? true : (switchesOff ? false : null),
       d.is_active,
       // the SIP domain changes only when the request sends the field; "" or null clears it,
       // a request without it keeps the stored domain (0-G1, F5 / G21)
       Object.prototype.hasOwnProperty.call(req.body ?? {}, 'sip_domain'),
       // 0-G2: a new password is stored encrypted too (bound to this row and its tenant); none = unchanged
       d.password != null ? encryptGatewayPassword(d.password, current) : null]
    );
    // Audit only a real change (the stored value is compared here, never logged or returned).
    if (row && d.password != null && d.password !== locked.password) await auditPasswordChanged(tq, req, row);
    return row;
  });

  if (!gw) return res.status(404).json({ error: 'Gateway not found' });
  res.json(gw);
});

// DELETE /api/v1/gateways/:id
//
// Review fix M2 (migration 055): a gateway is not deleted while it is being deployed. The deploy holds
// the per-name try-lock until FreeSWITCH has been reloaded and the result recorded; deleting in between
// could leave a written file that its deleted row does not reserve. A try-lock: never waits.
// D-2 (owner decision 1): the soft delete commits first, unchanged; a gateway that was deployed is then
// removed from FreeSWITCH in the same request (services/gatewayRemoval.js). The removal never undoes the
// delete. 200 { deleted: true, runtime, reason, warnings }; runtime null when it was never deployed (no
// FreeSWITCH call).
export const deleteGateway = asyncHandler(async (req, res) => {
  const tenantId = effectiveTenantId(req);
  const deleted = await withTransaction(async tq => {
    const { rows: [gw] } = await tq(
      `SELECT id, name FROM sip_gateways
       WHERE id = $1 AND ($2::int IS NULL OR tenant_id = $2) AND deleted_at IS NULL`,
      [req.params.id, tenantId]
    );
    if (!gw) return false;
    const { rows: [lock] } = await tq(GATEWAY_NAME_LOCK_SQL, [gw.name]);
    if (!lock?.ok) {
      throw apiError(409, 'GATEWAY_DEPLOY_RUNNING',
        `Another change to gateway "${gw.name}" is running (a deploy, or its removal from FreeSWITCH). Nothing was deleted. Wait a few seconds and try again.`);
    }
    const { rows: [row] } = await tq(
      `UPDATE sip_gateways SET deleted_at = now(), is_active = false
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING id, last_deployed_at`,
      [gw.id]
    );
    return row || null;
  });
  if (!deleted) return res.status(404).json({ error: 'Gateway not found' });
  if (deleted.last_deployed_at == null) return res.json({ deleted: true, runtime: null, reason: null, warnings: [] });
  const r = await removeGatewaySafely(deleted.id, { userId: req.user?.id });
  res.json({ deleted: true, ...r });
});

// POST /api/v1/gateways/:id/deploy
export const deployGatewayRoute = asyncHandler(async (req, res) => {
  const tenantId = effectiveTenantId(req);
  const { rows: [gw] } = await query(
    `SELECT id, name, is_active FROM sip_gateways
     WHERE id = $1 AND ($2::int IS NULL OR tenant_id = $2) AND deleted_at IS NULL`,
    [req.params.id, tenantId]
  );
  if (!gw) return res.status(404).json({ error: 'Gateway not found' });
  // An inactive gateway is never written to FreeSWITCH (0-G1, G16).
  if (!gw.is_active) {
    return res.status(409).json({
      error: `Gateway "${gw.name}" is switched off. Switch it on and save before deploying it.`,
      code:  'GATEWAY_INACTIVE',
    });
  }

  const result = await deployGateway(req.params.id);
  res.status(result.status === 'success' ? 200 : 422).json(result);
});

// ── D-2: deleted gateways still on FreeSWITCH ─────────────────────────────────────────────────────

const idParam = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : null);

// GET /api/v1/gateways/held — the scope's deleted gateways that FreeSWITCH may still run (deployed, name
// not released yet), plus released ones whose clean-up file could not be deleted. For the gateway screen's
// "Deleted — still on FreeSWITCH" section. Tenant ADMIN: own tenant; SUPER_ADMIN: all, or the selected one.
// reason (review F-L3): only a message written after the delete counts — every removal outcome writes one
// (updated_at > deleted_at; the delete itself does not touch updated_at). An older one is a deploy's message
// from before the delete, so a gateway not tried yet (e.g. deleted before D-2) gets a neutral reason.
export const NOT_TRIED_REASON = 'Not removed from FreeSWITCH yet. Use "Remove from FreeSWITCH" to remove it and free its name.';
export const listHeldGateways = asyncHandler(async (req, res) => {
  const tenantId = effectiveTenantId(req);
  const { rows } = await query(
    `SELECT id, tenant_id, name, deleted_at, last_deployed_at,
            CASE WHEN updated_at > deleted_at THEN deploy_message END AS deploy_message,
            (runtime_released_at IS NOT NULL) AS cleanup_file_left
       FROM sip_gateways
      WHERE ($1::int IS NULL OR tenant_id = $1)
        AND deleted_at IS NOT NULL AND last_deployed_at IS NOT NULL
        AND (runtime_released_at IS NULL OR deploy_message = $2)
      ORDER BY name, id`,
    [tenantId, CLEANUP_FILE_LEFT]
  );
  res.json({ gateways: rows.map(r => ({ ...r, reason: r.deploy_message || NOT_TRIED_REASON })) });
});

// POST /api/v1/gateways/:id/remove-from-server — retry the removal of a DELETED gateway, by row id
// (never by name, R-6). Idempotent: a gateway already released answers runtime 'released'.
export const removeFromServerRoute = asyncHandler(async (req, res) => {
  const tenantId = effectiveTenantId(req);
  const id = idParam(req.params.id);
  if (id == null) return res.status(404).json({ error: 'Gateway not found' });
  const { rows: [gw] } = await query(
    `SELECT id FROM sip_gateways
      WHERE id = $1 AND ($2::int IS NULL OR tenant_id = $2) AND deleted_at IS NOT NULL`,
    [id, tenantId]
  );
  if (!gw) return res.status(404).json({ error: 'Gateway not found' });
  const r = await removeGatewaySafely(gw.id, { userId: req.user?.id });
  res.json({ id: gw.id, ...r });
});
