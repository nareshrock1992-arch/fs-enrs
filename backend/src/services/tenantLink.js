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
