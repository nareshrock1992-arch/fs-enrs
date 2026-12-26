/**
 * D4-d — which SIP gateway files belong to the Gateways module (plan §2.6).
 *
 * A file under sip_profiles/ is a tenant gateway file when its name (without .xml) is the name of a gateway row
 * (sip_gateways, not deleted), or when it carries the Gateways module's marker comment (a file of a gateway whose
 * removal is still pending). Config Center deploy and rollback refuse to write such a file.
 */
import { query } from '../../../src/db/pool.js';
import { ENRS_GATEWAY_MARKER } from '../../../src/services/fsServerService.js';

export { ENRS_GATEWAY_MARKER };

/** Names of the gateways the Gateways module manages (sip_gateways.name of non-deleted rows). */
export async function loadTenantGatewayNames(q = query) {
  const { rows } = await q(`SELECT name FROM sip_gateways WHERE deleted_at IS NULL`);
  return new Set(rows.map((r) => String(r.name)));
}

/** Does this file text carry the Gateways module's marker? */
export const hasGatewayMarker = (text) => typeof text === 'string' && text.includes(ENRS_GATEWAY_MARKER);
