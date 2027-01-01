import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { superAdminOrAdmin } from '../../middleware/rbac.js';
import { effectiveTenantId } from '../../middleware/tenantScope.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { query } from '../../db/pool.js';
import { parseReportQuery } from './reports.js';

// Who sees what (0e, Batch 2):
//   SUPER_ADMIN  every record, as before (platform records, and records written before migration 057).
//   ADMIN        only records whose tenant_id column is their own tenant (from the signed token). The column is
//                filled by the writers from the database (owner of the affected object), never from the request.
//                Records with no tenant (platform, and every record written before 057) are never shown.
//                Platform details (file paths, server and ESL addresses, raw FreeSWITCH replies) are removed.
//   Other roles  403.
// Filters follow the report rules (malformed input is a 400).
const router = Router();
router.use(requireAuth, superAdminOrAdmin);

const TOKEN_RE = /^[a-z0-9_:.-]{1,64}$/i;
const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });

function token(value, name) {
  if (value === undefined || value === '') return null;
  if (!TOKEN_RE.test(String(value))) throw badRequest(`${name} is not valid`);
  return String(value);
}

function positiveInt(value, name) {
  if (value === undefined || value === '') return null;
  if (!/^\d{1,9}$/.test(String(value)) || Number(value) < 1) throw badRequest(`${name} must be a positive integer`);
  return Number(value);
}

// Keys that describe the platform, not the tenant's own data. Removed (at any depth) from a tenant admin's view.
const PLATFORM_KEYS = new Set([
  'file', 'files', 'backup', 'backup_path', 'path', 'paths', 'file_path', 'fs_path', 'deployed_file',
  'reload', 'reload_message', 'restore_reload', 'esl_message', 'esl_warning', 'esl_host', 'esl_port',
  'host', 'port', 'server', 'server_id', 'internal_key', 'scope_tenant_id', 'restored',
  // 0d (§2a.11): why a sign-in failed (wrong password vs inactive account) is for the Super Admin only.
  'failure_reason',
]);
// A server path or a host:port anywhere in a text (e.g. inside a deploy error message). A path starts the text or
// follows a space, quote or bracket, so dates (12/25/2026) and ratios (3/4) are left alone.
const EMBEDDED_PATH = /(?<=^|[\s'"([=:])(?:[a-z]:\\|\/)(?:[\w.@~+-]+[\\/])+[\w.@~+-]*/gi;
const ADDRESS = /\b(?:\d{1,3}(?:\.\d{1,3}){3}|localhost)(?::\d{1,5})?\b/gi;

/** A tenant admin's copy of `details`: platform keys dropped; server paths and addresses inside texts replaced. */
export function tenantSafeDetails(value) {
  if (Array.isArray(value)) return value.map(tenantSafeDetails);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (!PLATFORM_KEYS.has(k)) out[k] = tenantSafeDetails(v);
    return out;
  }
  if (typeof value === 'string') return value.replace(EMBEDDED_PATH, '[server path]').replace(ADDRESS, '[server]');
  return value;
}

// GET /api/v1/audit?from=&to=&action=&entity_type=&entity_id=&user_id=&audit_tenant_id=&page=&limit=
router.get('/', asyncHandler(async (req, res) => {
  const { from, to, page, limit, offset } = parseReportQuery(req.query);
  const platform = req.user.role === 'SUPER_ADMIN';
  // A tenant admin is always limited to their own tenant; audit_tenant_id is a Super Admin filter only.
  const ownTenant = platform ? null : effectiveTenantId(req);
  if (!platform && !ownTenant) return res.status(403).json({ error: 'Forbidden' });
  const filterTenant = platform ? positiveInt(req.query.audit_tenant_id, 'audit_tenant_id') : null;
  const params = [from, to, token(req.query.action, 'action'), token(req.query.entity_type, 'entity_type'),
    positiveInt(req.query.user_id, 'user_id'), filterTenant, ownTenant];
  const entityId = token(req.query.entity_id, 'entity_id');
  // $6: Super Admin filter (the column, or details.tenant_id for records written before 057).
  // $7: tenant admin scope (the column only).
  // The entity filter comes after the fixed parameters ($8 in the count, $10 in the list after LIMIT/OFFSET).
  const where = (e) => `($1::date IS NULL OR a.created_at >= $1::date)
       AND ($2::date IS NULL OR a.created_at <  $2::date + interval '1 day')
       AND ($3::text IS NULL OR a.action = $3)
       AND ($4::text IS NULL OR a.entity_type = $4)
       AND ($5::int  IS NULL OR (a.user_id = $5 AND ($7::int IS NULL OR $5 IN (SELECT id FROM users WHERE tenant_id = $7))))
       AND ($6::int  IS NULL OR a.tenant_id = $6 OR (a.tenant_id IS NULL AND a.details->>'tenant_id' = $6::text))
       AND ($7::int  IS NULL OR a.tenant_id = $7)
       AND ($${e}::text IS NULL OR a.entity_id = $${e})`;
  const { rows: [count] } = await query(`SELECT COUNT(*)::INT AS total FROM audit_logs a WHERE ${where(8)}`, [...params, entityId]);
  // A tenant admin sees the e-mail of users of their own tenant; anyone else is "Platform administrator".
  const { rows } = await query(
    `SELECT a.id, a.action, a.entity_type, a.entity_id, a.details, a.created_at, a.user_id, a.tenant_id,
            CASE WHEN $7::int IS NULL OR u.tenant_id = $7 THEN u.email
                 WHEN a.user_id IS NULL THEN NULL ELSE 'Platform administrator' END AS user_email
       FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
      WHERE ${where(10)}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT $8 OFFSET $9`,
    [...params, limit, offset, entityId]
  );
  const scope = 'WHERE ($1::int IS NULL OR tenant_id = $1)';
  const { rows: actions } = await query(`SELECT DISTINCT action FROM audit_logs ${scope} ORDER BY action LIMIT 200`, [ownTenant]);
  const { rows: entityTypes } = await query(
    `SELECT DISTINCT entity_type FROM audit_logs ${scope} AND entity_type IS NOT NULL ORDER BY entity_type LIMIT 200`, [ownTenant]);
  res.json({
    entries: platform ? rows : rows.map((r) => ({ ...r, user_id: r.user_email === 'Platform administrator' ? null : r.user_id,
      details: tenantSafeDetails(r.details) })),
    total: count?.total ?? 0, page, limit,
    actions: actions.map((a) => a.action), entity_types: entityTypes.map((e) => e.entity_type),
  });
}));

export default router;
