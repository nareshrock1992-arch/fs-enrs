/**
 * F-3 tenant rule for a number's link to its service (FS-ENGINEERING/feature-briefs/pbx-w0-f3-tenant-join-fix.md).
 *
 * A number (emergency_numbers) points to its IVR flow, ENS or ERS configuration by id. Following that link ALWAYS
 * requires the service to belong to the number's tenant; a link that crosses tenants is treated as "no service
 * linked". Today's APIs refuse to create such a link, but one already in the data must never reach, show or change
 * another tenant's service. The comparison is the same as the Numbers page (IS NOT DISTINCT FROM).
 *
 * On the call-time paths a refused lookup is logged once with ids only (no caller number, no PIN).
 */
import { query } from '../db/pool.js';
import { logger } from '../infrastructure/index.js';

const LINKS = {
  ivr: { column: 'ivr_flow_id', table: 'ivr_flows' },
  ens: { column: 'ens_configuration_id', table: 'ens_configurations' },
  ers: { column: 'ers_configuration_id', table: 'ers_configurations' },
};

/**
 * Called on a lookup's "not found" path only. If the number exists but its link points into another tenant, writes one
 * warning with the ids. Never throws: a failing diagnostic must not change the call's answer.
 */
export async function logCrossTenantLink(kind, number, module = 'tenant-link') {
  const link = LINKS[kind];
  if (!link || !number) return;
  try {
    const { rows } = await query(
      `SELECT en.id AS number_id, en.tenant_id AS number_tenant, s.id AS service_id, s.tenant_id AS service_tenant
         FROM emergency_numbers en
         JOIN ${link.table} s ON s.id = en.${link.column}
        WHERE en.number = $1 AND en.deleted_at IS NULL
          AND s.tenant_id IS DISTINCT FROM en.tenant_id
        LIMIT 5`,
      [String(number)]
    );
    for (const r of rows) {
      logger.warn({ module, kind, number_id: r.number_id, number_tenant: r.number_tenant, service_id: r.service_id,
        service_tenant: r.service_tenant }, 'Refused a number linked to a service of another tenant (F-3)');
    }
  } catch (err) {
    logger.error({ module, kind, err: err.message }, 'Cross-tenant link check failed');
  }
}

// ── F-7: service ids inside a published IVR flow (FS-ENGINEERING/feature-briefs/pbx-w0-f7-graph-service-ids.md) ──
//
// Publishing already checks every ENS / ERS id in a flow against the flow's tenant, but an older published version (or
// one edited in the database) could still name another tenant's service, and each step then calls the backend with
// that id. So the call-time flow fetch checks every id once, centrally, before the graph reaches FreeSWITCH.

// Only the `ers` step falls back to a session variable when it has no id (registry.js exec_ers); the other ERS steps
// hang up or take their fallback branch without one, and publishing allows that (a designer warning only).
const VARIABLE_FALLBACK_STEPS = new Set(['ers']);
const GRAPH_KEYS = [
  { kind: 'ens', key: 'ens_configuration_id', table: 'ens_configurations' },
  { kind: 'ers', key: 'ers_configuration_id', table: 'ers_configurations' },
];
const isUnset = (v) => v === undefined || v === null || v === '' || v === 0;
const isId = (v) => Number.isInteger(v) && v > 0 && v <= 2147483647;
const sameTenant = (a, b) => (a == null ? null : Number(a)) === (b == null ? null : Number(b)); // IS NOT DISTINCT FROM

/**
 * Every problem that makes a published graph unsafe to run for a number of `tenantId`:
 *  - foreign: the id belongs to another tenant (soft-deleted services are checked by their tenant too);
 *  - unknown: no service row has this id (a hard delete or a hand edit): the flow cannot be checked, so it fails
 *    closed (soft-deleted services still have their row and are judged by their tenant);
 *  - invalid: the id is not a positive whole number, so it cannot be checked;
 *  - missing: an `ers` step without its own id: it would fall back to a session variable, which no check can see
 *    (publishing requires the id on this step). ers_ring_all / ers_overflow_check / ers_overflow_wait without an id
 *    are served as before: they read no variable, so they reach no service.
 * An ENS step without an id is allowed: it takes the service from a variable or the dialled number, and the backend
 * checks that service against the routed number at call time (IVR-12).
 * Returns [{ node_id, kind, reason, service_id?, service_tenant? }] — ids only.
 */
export async function graphServiceProblems(nodes, tenantId) {
  const problems = [];
  const wanted = { ens: new Map(), ers: new Map() };
  for (const [nodeId, node] of Object.entries(nodes && typeof nodes === 'object' ? nodes : {})) {
    if (!node || typeof node !== 'object') continue;
    for (const { kind, key } of GRAPH_KEYS) {
      const v = node[key];
      if (isUnset(v)) {
        if (kind === 'ers' && VARIABLE_FALLBACK_STEPS.has(node.type)) problems.push({ node_id: nodeId, kind, reason: 'missing' });
        continue;
      }
      if (!isId(v)) { problems.push({ node_id: nodeId, kind, reason: 'invalid' }); continue; }
      if (!wanted[kind].has(v)) wanted[kind].set(v, []);
      wanted[kind].get(v).push(nodeId);
    }
  }
  for (const { kind, table } of GRAPH_KEYS) {
    const ids = [...wanted[kind].keys()];
    if (!ids.length) continue;
    // No deleted_at filter: a deleted service is still judged by the tenant it belonged to.
    const { rows } = await query(`SELECT id, tenant_id FROM ${table} WHERE id = ANY($1::int[])`, [ids]);
    const owner = new Map(rows.map((r) => [Number(r.id), r.tenant_id]));
    for (const id of ids) {
      for (const nodeId of wanted[kind].get(id)) {
        if (!owner.has(id)) problems.push({ node_id: nodeId, kind, reason: 'unknown', service_id: id });
        else if (!sameTenant(owner.get(id), tenantId)) {
          problems.push({ node_id: nodeId, kind, reason: 'foreign', service_id: id, service_tenant: owner.get(id) });
        }
      }
    }
  }
  return problems;
}

/**
 * F-7 defence in depth for the ERS calls that carry the number the call was routed on (ring-all: emergency_number,
 * overflow enqueue: destination_number), the same rule as ENS IVR-12: refuse when that number is registered and none
 * of its tenants owns the service. An absent or unregistered number is not refused (older scripts, test callers).
 */
export async function routedNumberRefuses(serviceTenant, rawNumber) {
  // Normalised like GET /internal/ivr/lookup (digits and +), so both compare the same stored number.
  const number = typeof rawNumber === 'string' ? rawNumber.trim().replace(/[^\d+]/g, '') : '';
  if (!number) return false;
  const { rows } = await query(
    `SELECT DISTINCT tenant_id FROM emergency_numbers WHERE number = $1 AND deleted_at IS NULL AND is_active = true`,
    [number]
  );
  return rows.length > 0 && !rows.some((r) => sameTenant(r.tenant_id, serviceTenant));
}
