// ── PBX REL-1: Telephony & routing → Numbers (read-only) ─────────────────────────────────────────────────────
//
// Brief: FS-ENGINEERING/feature-briefs/pbx-rel1-numbers-test-a-number.md (AC1–AC7).
//
// Who sees what (SUPER_ADMIN and ADMIN only; routes/v1/pbx.js):
//   SUPER_ADMIN  every tenant's numbers (?tenant_id= narrows), plus numbers the server answers through dialplan
//                entries the platform does not own (read-only, from the live DialplanInspector).
//   ADMIN        own tenant's numbers only (tenant from the token, never from the request). A number of another
//                tenant, or an unknown one, is "not set up for your organisation" — never another tenant's data, and
//                FreeSWITCH is not asked.
// Read-only: SELECTs only; FreeSWITCH gets only the inspector's allow-listed read commands. Output is masked.

import { z } from 'zod';
import { query } from '../db/pool.js';
import { effectiveTenantId } from '../middleware/tenantScope.js';
import { maskDeep } from '../../platform/configuration/secrets/secretFields.js';
import { createLiveInspector } from '../../platform/configuration/inspector/liveInspector.js';
import {
  registryItem, serverNumbers, explainNumber, routingGaps, normalizeNumber, NUMBER_RE, KINDS,
} from '../services/pbx/numberRouting.js';

export const MAX_ROWS = 2000;
export const INSPECT_TIMEOUT_MS = 15_000;

// Names of the configuration behind each number; a configuration of another tenant is never named.
const REGISTRY_SQL = `
  SELECT en.id, en.number, en.type, en.description, en.is_active, en.tenant_id, t.name AS tenant_name,
         en.ivr_flow_id, f.name AS ivr_name, f.flow_uuid,
         en.ens_configuration_id, ens.name AS ens_name,
         en.ers_configuration_id, ers.name AS ers_name
    FROM emergency_numbers en
    LEFT JOIN tenants t            ON t.id = en.tenant_id
    LEFT JOIN ivr_flows f          ON f.id = en.ivr_flow_id AND f.deleted_at IS NULL
                                  AND f.tenant_id IS NOT DISTINCT FROM en.tenant_id
    LEFT JOIN ens_configurations ens ON ens.id = en.ens_configuration_id AND ens.deleted_at IS NULL
                                  AND ens.tenant_id IS NOT DISTINCT FROM en.tenant_id
    LEFT JOIN ers_configurations ers ON ers.id = en.ers_configuration_id AND ers.deleted_at IS NULL
                                  AND ers.tenant_id IS NOT DISTINCT FROM en.tenant_id
   WHERE en.deleted_at IS NULL`;

const explainSchema = z.object({
  number: z.string().max(64).transform(normalizeNumber)
    .refine((v) => NUMBER_RE.test(v), { message: 'Enter a phone number: digits, with an optional + at the start, * or #' }),
}).passthrough(); // tenant_id (added by the browser for Super Admin) is read through tenantScope, never trusted here

// One inspection at a time for all callers: a request that arrives while one runs shares its answer, so slow
// FreeSWITCH answers never pile up (the race below does not cancel a running inspection).
// One that hangs for longer than twice the timeout is given up, so a stuck FreeSWITCH cannot block later checks.
let inFlight = null;
let inFlightAt = 0;
function sharedInspection(makeInspector, timeoutMs) {
  if (!inFlight || Date.now() - inFlightAt > timeoutMs * 2) {
    const p = Promise.resolve().then(makeInspector).then((i) => i.inspect({ routing: true }))
      .finally(() => { if (inFlight === p) inFlight = null; });
    p.catch(() => {});          // the losing side of a timeout race must not become an unhandled rejection
    inFlight = p;
    inFlightAt = Date.now();
  }
  return inFlight;
}

/** The inspection with routing details, or { error } when FreeSWITCH cannot be asked in time. Never throws. */
export async function inspectSafely(makeInspector = createLiveInspector, timeoutMs = INSPECT_TIMEOUT_MS) {
  let timer;
  try {
    const inspection = await Promise.race([
      sharedInspection(makeInspector, timeoutMs),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('FreeSWITCH did not answer in time')), timeoutMs); }),
    ]);
    // No dialplan could be read at all (ESL down, empty or unreadable reply): the server was not really checked.
    if (!(inspection.contexts || []).length) {
      const down = (inspection.incompleteReasons || []).some((r) => r.code === 'esl_unavailable');
      return { inspection: null, error: down ? 'FreeSWITCH is not reachable' : 'FreeSWITCH returned no readable call rules' };
    }
    return { inspection, error: null };
  } catch (err) {
    return { inspection: null, error: /in time/.test(err?.message) ? 'FreeSWITCH did not answer in time' : 'FreeSWITCH is not reachable' };
  } finally {
    clearTimeout(timer);
  }
}

const isPlatform = (req) => req.user?.role === 'SUPER_ADMIN';

// GET /pbx/numbers[?tenant_id=]
export async function listNumbers(req, res) {
  const tenantId = effectiveTenantId(req);   // ADMIN: own tenant (403 without one); SUPER_ADMIN: selected or null
  const { rows } = await query(`${REGISTRY_SQL} AND ($1::int IS NULL OR en.tenant_id = $1) ORDER BY en.number LIMIT ${MAX_ROWS}`, [tenantId]);
  const items = rows.map(registryItem);
  const truncated = rows.length === MAX_ROWS;

  let serverScan = null;
  if (isPlatform(req)) {
    const { inspection, error } = await inspectSafely();
    if (inspection) {
      // All registry numbers, not only this page's tenant: a number of another tenant is not "server-only".
      const { rows: all } = await query(`SELECT number FROM emergency_numbers WHERE deleted_at IS NULL`);
      const found = serverNumbers(inspection, new Set(all.map((r) => r.number)));
      items.push(...found.items);
      const gaps = routingGaps(inspection);   // only gaps that can change where a number goes
      serverScan = {
        complete: gaps.length === 0,
        checkedAt: inspection.inspectedAt ?? null,
        patterns: found.patterns,
        reasons: gaps.slice(0, 5).map((r) => r.detail),
      };
    } else {
      serverScan = { complete: false, checkedAt: null, patterns: 0, unavailable: true, reasons: [error] };
    }
  }

  res.set('Cache-Control', 'no-store');
  res.json(maskDeep({ items, total: items.length, truncated, kinds: KINDS, serverScan }, null));
}

// POST /pbx/numbers/explain { number }
export async function explain(req, res) {
  const { number } = explainSchema.parse(req.body ?? {});
  const platform = isPlatform(req);
  const tenantId = effectiveTenantId(req);   // validates ?tenant_id= for Super Admin; ADMIN: own tenant

  const { rows: [row] } = await query(`${REGISTRY_SQL} AND en.number = $1 LIMIT 1`, [number]);
  // A tenant user sees only their own tenant's number; anything else is "not set up for your organisation".
  const visible = row && (platform || row.tenant_id === tenantId) ? row : null;

  let registry = null;
  if (visible) {
    registry = { ...registryItem(visible), flowUuid: visible.flow_uuid ?? null, version: null };
    if (visible.ivr_flow_id && visible.ivr_name) {
      const { rows: [v] } = await query(
        `SELECT MAX(version_number)::int AS version FROM ivr_flow_versions WHERE ivr_flow_id = $1`, [visible.ivr_flow_id]);
      registry.version = v?.version ?? null;
    }
  }

  let inspection = null;
  let inspectorError = null;
  if (platform || registry) {
    ({ inspection, error: inspectorError } = await inspectSafely());
  }

  const result = explainNumber({ number, registry, inspection, inspectorError, platform });
  res.set('Cache-Control', 'no-store');
  res.json(maskDeep({
    ...result,
    destination: registry?.destination ?? null,
    tenant: platform ? registry?.tenant ?? null : undefined,
    checkedAt: inspection?.inspectedAt ?? null,
  }, null));
}
