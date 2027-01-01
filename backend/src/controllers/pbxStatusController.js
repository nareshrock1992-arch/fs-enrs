// ── PBX REL-1 slice 2: GET /api/v1/pbx/status — Phone system status (read-only) ──────────────────────────────
//
// Brief: FS-ENGINEERING/feature-briefs/pbx-rel1-slice2-phone-system-status.md.
// SUPER_ADMIN: everything (all tenants, or one with ?tenant_id=). ADMIN: own tenant from the token; no server facts
// (see services/pbx/phoneSystemStatus.js for the exact split). Other roles: 403 (routes/v1/pbx.js).
// Read-only: SELECTs, FreeSWITCH read commands from STATUS_COMMANDS, and (Super Admin) the shared read-only dialplan
// inspection of slice 1. Each source has its own time limit; a failing source makes only its part "unavailable".

import { query } from '../db/pool.js';
import { effectiveTenantId } from '../middleware/tenantScope.js';
import { maskDeep } from '../../platform/configuration/secrets/secretFields.js';
import {
  assertStatusCommand, parseFsStatus, parseSofiaProfiles, callingPart, trunksPart, ivrPart, unmanagedPart, attentionItems,
} from '../services/pbx/phoneSystemStatus.js';
import { parseGateways } from '../services/registrationService.js';
import { inspectSafely } from './pbxNumbersController.js';

export const SOURCE_TIMEOUT_MS = 5000;

/** Resolves to the value, or to `fallback` when the promise fails or takes longer than `ms`. Never throws. */
export async function within(promise, ms, fallback) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
    ]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

const TRUNKS_SQL = `
  SELECT g.name, g.type, g.register, g.is_active, g.last_deployed_at, g.deploy_state, g.deploy_message,
         (g.updated_at > g.last_deployed_at) AS changed_since_deploy,   -- an apply sets both to the same now()
         (g.deleted_at IS NOT NULL) AS deleted,
         g.tenant_id, t.name AS tenant_name
    FROM sip_gateways g
    LEFT JOIN tenants t ON t.id = g.tenant_id
   WHERE (g.deleted_at IS NULL OR (g.last_deployed_at IS NOT NULL AND g.runtime_released_at IS NULL))
     AND ($1::int IS NULL OR g.tenant_id = $1)
   ORDER BY g.name`;

// Every gateway the platform knows, all tenants, including deleted ones FreeSWITCH may still run: used only to tell
// which running trunks are server-only (Super Admin).
const KNOWN_TRUNK_NAMES_SQL = `
  SELECT name FROM sip_gateways
   WHERE deleted_at IS NULL OR (last_deployed_at IS NOT NULL AND runtime_released_at IS NULL)`;

// Per IVR flow in scope: latest PUBLISHED version (what callers hear: ivrInternalController serves it) and the latest
// deploy (success or not), which writes the number bindings to the phone system.
const IVR_SQL = `
  SELECT f.name, f.flow_uuid, t.name AS tenant_name,
         (SELECT MAX(v.version_number) FROM ivr_flow_versions v
           WHERE v.ivr_flow_id = f.id AND v.published_at IS NOT NULL)::int AS latest_version,
         d.deployed_at, d.status AS deploy_status, u.full_name AS deployed_by_name
    FROM ivr_flows f
    LEFT JOIN tenants t ON t.id = f.tenant_id
    LEFT JOIN LATERAL (
      SELECT version_number, deployed_at, status, deployed_by FROM ivr_flow_deployments
       WHERE flow_uuid = f.flow_uuid ORDER BY deployed_at DESC LIMIT 1
    ) d ON true
    LEFT JOIN users u ON u.id = d.deployed_by
   WHERE f.deleted_at IS NULL AND ($1::int IS NULL OR f.tenant_id = $1)
     AND (d.deployed_at IS NOT NULL OR EXISTS (SELECT 1 FROM ivr_flow_versions v WHERE v.ivr_flow_id = f.id AND v.published_at IS NOT NULL))
   ORDER BY d.deployed_at DESC NULLS LAST, f.name
   LIMIT 200`;

// The shared IVR files: the most recently changed one says how the last IVR change went (an old row for a path no
// longer used is never updated, so ranking by severity would keep reporting an old failure).
const IVR_FILE_SQL = `
  SELECT state, deployed_at, updated_at, message FROM fs_managed_files
   WHERE module = 'ivr'
   ORDER BY updated_at DESC NULLS LAST
   LIMIT 1`;

async function liveEsl() {
  const esl = await import('../services/eslService.js');
  return {
    connected: () => Boolean(esl.eslStatus()?.connected),
    command: (cmd) => esl.eslCommand(assertStatusCommand(cmd), SOURCE_TIMEOUT_MS),
  };
}

/**
 * @param {{ esl?: Function, q?: Function, inspect?: Function }} deps  injected in tests
 */
export function makeGetStatus({ esl = liveEsl, q = query, inspect = inspectSafely } = {}) {
  return async function getStatus(req, res) {
    const platform = req.user?.role === 'SUPER_ADMIN';
    const tenantId = effectiveTenantId(req);          // ADMIN: own tenant (403 without); SUPER_ADMIN: selected or null

    const e = await within(esl(), SOURCE_TIMEOUT_MS, null);
    const connected = Boolean(e?.connected());
    const ask = (cmd) => (connected ? within(e.command(cmd), SOURCE_TIMEOUT_MS, null) : Promise.resolve(null));
    const rows = (sql, params) => within(q(sql, params).then((r) => r.rows), SOURCE_TIMEOUT_MS, null);

    const [statusText, profilesXml, gatewaysXml, trunkRows, knownNames, flows, fileRows, inspected] = await Promise.all([
      ask('status'),
      platform ? ask('sofia xmlstatus') : null,
      ask('sofia xmlstatus gateway'),
      rows(TRUNKS_SQL, [tenantId]),
      platform ? rows(KNOWN_TRUNK_NAMES_SQL, []) : null,
      rows(IVR_SQL, [tenantId]),
      rows(IVR_FILE_SQL, []),
      platform ? inspect() : null,
    ]);

    const calling = callingPart({
      connected,
      status: statusText == null ? null : parseFsStatus(statusText),
      profiles: profilesXml == null ? null : parseSofiaProfiles(profilesXml),
    }, platform);

    // An -ERR or other non-XML reply is "not read", never "no gateways running" (that would mark every trunk down).
    const live = gatewaysXml == null || !/<gateways[\s>]/.test(String(gatewaysXml)) ? null : parseGateways(gatewaysXml);
    const trunks = trunkRows == null
      ? { available: false, reason: 'Trunks could not be read.' }
      : trunksPart(trunkRows, live, platform, knownNames ? new Set(knownNames.map((r) => r.name)) : null);

    const ivr = flows == null
      ? { available: false, reason: 'IVR deploys could not be read.' }
      : ivrPart(flows, fileRows?.[0] ?? null, platform);

    const body = {
      checkedAt: new Date().toISOString(),
      scope: platform ? (tenantId == null ? 'all' : 'tenant') : 'tenant',
      calling,
      trunks,
      ivr,
      attention: attentionItems({ calling, trunks, ivr, platform }),
    };
    if (platform) body.unmanaged = unmanagedPart(inspected?.inspection ?? null, inspected?.error ?? null);

    res.set('Cache-Control', 'no-store');
    res.json(maskDeep(body, null));
  };
}

export const getStatus = makeGetStatus();
