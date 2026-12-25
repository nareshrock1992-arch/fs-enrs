/**
 * FreeSWITCH server record, gateway deploy permission and adoption — 0-G1 Stage B (M-1).
 *
 * After migration 054 there is no server row (design decision M-1). Until a SUPER_ADMIN
 * records how the server is used (model A = shared / customer-owned, B = dedicated) and
 * adopts the gateway files written before the upgrade, every gateway deploy is refused.
 * Model A also needs an active ownership grant for the gateway's SIP profile.
 *
 * Minimum adoption (Stage B3): a read-only inventory of the gateway files on the server and
 * an "adopt" step that records the time. Rewriting files as enrs_gw_<id>.xml stays in WP6.
 * The inventory never returns file contents (they hold SIP passwords).
 */

import { promises as fs } from 'fs';
import path from 'path';
import { query } from '../db/pool.js';
import { fsPathService } from './freeSwitchPathService.js';
import { generateGatewayXml } from '../utils/gatewayXmlGenerator.js';
import { gatewayXmlInput } from './gatewayPassword.js';

export const ENRS_GATEWAY_MARKER = 'ENRS SIP Gateway:';
const ACTIVE_CAMPAIGN = `('queued','running','paused')`;

export function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, httpBody: { error: message, code } });
}

const MAX_GATEWAY_FILE_BYTES = 1024 * 1024;   // a gateway file is a few hundred bytes

export async function getActiveServer(tq = query) {
  const { rows: [srv] } = await tq(
    `SELECT id, name, deployment_model, adopted_at, created_by, created_at, updated_at
       FROM freeswitch_servers WHERE deleted_at IS NULL`
  );
  return srv || null;
}

export async function activeGrants(serverId, tq = query) {
  const { rows } = await tq(
    `SELECT id, sip_profile, approved_by, approved_on, reference, recorded_by, recorded_at
       FROM gateway_ownership_grants WHERE server_id = $1 AND revoked_at IS NULL ORDER BY sip_profile`,
    [serverId]
  );
  return rows;
}

/**
 * Is deploying this gateway allowed? Returns null when allowed, else { code, message } in
 * plain words for the admin. Pure read; the caller decides what to record.
 */
export async function deployRefusal(gw, profile = gw.sip_profile, tq = query) {
  const srv = await getActiveServer(tq);
  if (!srv) {
    return { code: 'SERVER_NOT_READY',
      message: 'Gateway deploys are paused: a Super Admin must first record how this FreeSWITCH server is used and adopt its existing gateway files. Calls keep working.' };
  }
  if (!srv.adopted_at) {
    return { code: 'SERVER_NOT_READY',
      message: 'Gateway deploys are paused: a Super Admin must adopt the gateway files that were on the server before the upgrade. Calls keep working.' };
  }
  if (srv.deployment_model === 'A') {
    const grants = await activeGrants(srv.id, tq);
    if (!grants.some(g => g.sip_profile === profile)) {
      return { code: 'PROFILE_NOT_APPROVED',
        message: `This FreeSWITCH server is shared, and FS-ENRS has no approval to write gateway files in the "${profile}" profile. A Super Admin can record the owner's approval.` };
    }
  }
  return null;
}

// Same comparison rule as the design: an FS-ENRS file is "legacy" when it equals what the
// generator writes today for the saved row, apart from the "Generated:" timestamp line.
const withoutTimestamp = s => String(s).replace(/\r\n/g, '\n').replace(/^\s*Generated: .*$/m, '').trim();

/**
 * Read-only inventory of gateway files under sip_profiles/<profile>/*.xml.
 * kind: legacy (FS-ENRS file, matches the saved gateway) · edited (FS-ENRS marker, content
 * differs or no saved gateway) · unknown (0-G2: FS-ENRS file of a saved gateway whose stored
 * password cannot be read — key missing — so it cannot be compared) · customer (no FS-ENRS
 * marker) · missing (gateway was deployed but its file is gone).
 */
export async function gatewayInventory() {
  const root = fsPathService.getSipProfileDir();
  const { rows: gateways } = await query(
    `SELECT * FROM sip_gateways WHERE deleted_at IS NULL ORDER BY id`
  );
  const byName = new Map(gateways.map(g => [g.name, g]));
  const files = [];
  let profiles = [];
  try {
    profiles = (await fs.readdir(root, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name);
  } catch (err) {
    return { root, readable: false, reason: err.code === 'ENOENT' ? 'The SIP profile folder does not exist.' : 'The SIP profile folder cannot be read.', files: [], missing: [], unreadable: [] };
  }
  // Anything that cannot be read is listed, never skipped quietly: adoption needs the full picture.
  const unreadable = [];
  const seen = new Set();
  for (const profile of profiles.sort()) {
    let names = [];
    try { names = await fs.readdir(path.posix.join(root, profile)); } catch { unreadable.push(`${profile}/`); continue; }
    for (const file of names.filter(n => n.toLowerCase().endsWith('.xml')).sort()) {
      const rel = `${profile}/${file}`;
      let text = '';
      try {
        const full = path.posix.join(root, profile, file);
        const st = await fs.stat(full);
        if (!st.isFile() || st.size > MAX_GATEWAY_FILE_BYTES) { unreadable.push(rel); continue; }
        text = await fs.readFile(full, 'utf8');
      } catch { unreadable.push(rel); continue; }
      const gwName = file.replace(/\.xml$/i, '');
      const gw = byName.get(gwName);
      let kind = 'customer';
      if (text.includes(ENRS_GATEWAY_MARKER)) {
        let expected = null;
        if (gw) {
          try { expected = generateGatewayXml(gatewayXmlInput(gw)); }
          catch { kind = 'unknown'; }              // 0-G2: no guess when the password cannot be read
        }
        if (kind !== 'unknown') {
          kind = expected != null && withoutTimestamp(text) === withoutTimestamp(expected) ? 'legacy' : 'edited';
        }
      }
      if (gw && kind !== 'customer') seen.add(gw.id);
      files.push({ file: rel, profile, kind, gateway_id: kind === 'customer' ? null : gw?.id ?? null,
        gateway_name: kind === 'customer' ? null : gw?.name ?? null, tenant_id: kind === 'customer' ? null : gw?.tenant_id ?? null });
    }
  }
  const missing = gateways
    .filter(g => g.last_deployed_at && !seen.has(g.id))
    .map(g => ({ gateway_id: g.id, gateway_name: g.name, tenant_id: g.tenant_id }));
  return { root, readable: true, files, missing, unreadable };
}

export async function activeCampaigns(tq = query) {
  const { rows } = await tq(
    `SELECT c.id, c.status, cfg.name AS configuration_name
       FROM ens_campaigns c JOIN ens_configurations cfg ON cfg.id = c.ens_configuration_id
      WHERE c.status IN ${ACTIVE_CAMPAIGN} ORDER BY c.created_at LIMIT 5`
  );
  return rows;
}

// Deploys take this lock shared; every change to the server record or its approvals takes it
// exclusively (see fsServerController). So an approval cannot be withdrawn, or the model
// changed, between a deploy's check and its file write.
export const SERVER_LOCK_SQL = `hashtext('freeswitch_servers')`;

// tenantId (0e): the tenant that owns the affected object, taken from the database by the caller — never from
// request input. NULL = a platform record, visible to the Super Admin only.
export async function writeAudit(tq, userId, action, entityType, entityId, details, tenantId = null) {
  await tq(
    `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details, tenant_id) VALUES ($1,$2,$3,$4,$5,$6)`,
    [userId ?? null, action, entityType, entityId == null ? null : String(entityId), JSON.stringify(details ?? {}),
     tenantId ?? null]
  );
}
