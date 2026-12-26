/**
 * D4 — reconcile of stored Config Center history (start-up, `npm run config:secrets`, `npm run gateway:rekey`).
 * Plan: FS-ENGINEERING/feature-briefs/enrs-d4-config-center-secrets.md §2.7. Same pattern as 0-G2
 * (services/gatewayPasswordReconcile.js): one short transaction per row, row locked (FOR UPDATE, lock_timeout 5 s).
 *
 * config_versions, by content_format:
 *   NULL / 'legacy-plain' (pre-D4: xml_content is the exact text)
 *       with the key    → exact text encrypted into xml_content_enc FIRST, then xml_content / diff_summary /
 *                         deploy_meta masked, plain fingerprint → keyed       → 'masked+enc-v1' (count: encrypted)
 *       without the key → masked only (the exact text of these OLD rows is then gone: their rollback is refused)
 *                                                                              → 'masked'        (count: masked)
 *   'masked+enc-v1' under GATEWAY_KEY_FILE_OLD, rekey only → decrypted and encrypted again   (count: rekeyed)
 *   anything else → unchanged. A row whose exact copy cannot be read is counted as failed and left as it is.
 * config_audit_log (no format column): deploy_meta and error masked when they still hold a secret (count: audit).
 * Fingerprints written before D4 (plain SHA-256 of a file that may hold a short PIN): in config_versions.checksum
 * and deploy_meta.checksumBefore / checksumAfter, and in the audit old_value / new_value / deploy_meta. Each one
 * that is the plain SHA-256 of the version's exact text becomes keyed (key loaded; the row checksum, which cannot
 * be empty, gets the per-process fingerprint without the key); every other pre-D4 one becomes null. D4 records
 * carry deploy_meta.checksums ('keyed' / 'process'); audit rows done here get 'reconciled' (so a second run skips them).
 *
 * Running it twice changes nothing the second time. Never blocks or stops the start-up. Nothing here logs or
 * prints a row, a parameter, a file text or an error object: only counts and error codes.
 */

import { query, withTransaction } from '../../../src/db/pool.js';
import { gatewayKeyStatus, secretKeyId, keyedChecksumCandidates, sameHex } from '../../../src/services/secretBox.js';
import { logger } from '../../../src/infrastructure/logger.js';
import { maskText, maskDiffLines, maskDeep, maskError } from './secretFields.js';
import {
  CONTENT_FORMAT, encryptVersionContent, decryptVersionContent, configChecksum, plainSha256, storedKeyedChecksum,
  exactContentOrNull,
} from './versionSecrets.js';

const log = logger.forModule('config-secrets-reconcile');
const codeOf = (err) => String(err?.code || 'ERROR').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const CHECKSUM_FIELDS = ['checksumBefore', 'checksumAfter'];
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** A pre-D4 fingerprint: keyed when it is the plain SHA-256 of `exact` and the key is loaded, else null. */
function rekeyedOrNull(value, exact) {
  if (typeof value !== 'string' || value === '') return value ?? null;
  return exact != null && value === plainSha256(exact) ? storedKeyedChecksum(exact) : null;
}

/** The same object with its pre-D4 fingerprint fields replaced (top level only, where they are written). */
function withChecksums(obj, exact) {
  if (!isObj(obj) || !CHECKSUM_FIELDS.some((f) => Object.hasOwn(obj, f))) return obj;
  const out = { ...obj };
  for (const f of CHECKSUM_FIELDS) if (Object.hasOwn(out, f)) out[f] = rekeyedOrNull(out[f], exact);
  return out;
}

/** Plan for one locked config_versions row: { set: { column: value } | null, kind }. Pure apart from crypto. */
export function planVersionRow(row, { rekey = false, key }) {
  const legacy = row.content_format == null || row.content_format === CONTENT_FORMAT.LEGACY;
  if (legacy) {
    const exact = row.xml_content ?? '';
    const set = {
      xml_content:  maskText(exact, row.provider_id),
      diff_summary: maskDiffLines(row.diff_summary ?? null, row.provider_id),
      deploy_meta:  row.deploy_meta == null ? null : withChecksums(maskDeep(row.deploy_meta, row.provider_id), exact),
      reason:       maskText(row.reason ?? null, row.provider_id),
    };
    if (row.checksum === plainSha256(exact)) set.checksum = configChecksum(exact);
    if (key.available) {
      set.xml_content_enc = encryptVersionContent(exact, { id: row.id, tenantId: row.tenant_id });
      set.content_format = CONTENT_FORMAT.ENCRYPTED;
      return { set, kind: 'encrypted' };
    }
    set.content_format = CONTENT_FORMAT.MASKED;
    return { set, kind: 'masked' };
  }
  if (rekey && row.content_format === CONTENT_FORMAT.ENCRYPTED && row.xml_content_enc
      && secretKeyId(row.xml_content_enc) !== key.keyId) {
    const exact = decryptVersionContent(row).plain;     // throws → counted as failed, nothing written
    const set = { xml_content_enc: encryptVersionContent(exact, { id: row.id, tenantId: row.tenant_id }) };
    // A fingerprint keyed with the old key moves to the current one.
    const [current, ...older] = keyedChecksumCandidates(exact);
    if (older.some((c) => sameHex(c, String(row.checksum ?? '')))) set.checksum = current;
    return { set, kind: 'rekeyed' };
  }
  return { set: null, kind: null };
}

/** Does this audit row still hold fingerprints written before D4 (no deploy_meta.checksums marker)? */
export function auditHasLegacyChecksums(row) {
  if (isObj(row.deploy_meta) && Object.hasOwn(row.deploy_meta, 'checksums')) return false;
  return [row.deploy_meta, row.old_value, row.new_value].some((o) => isObj(o) && CHECKSUM_FIELDS.some((f) => typeof o[f] === 'string'));
}

/**
 * Plan for one audit row: masked deploy_meta / error and (pre-D4 rows) fingerprints keyed or cleared; null when
 * nothing is left to do. `exact`: the exact text of the row's version, when it can be read (else null).
 */
export function planAuditRow(row, exact = null) {
  let deployMeta = row.deploy_meta == null ? null : maskDeep(row.deploy_meta, row.provider_id);
  const error = row.error == null ? null : maskError(row.error, { providerId: row.provider_id });
  const set = {};
  if (auditHasLegacyChecksums(row)) {
    deployMeta = { ...withChecksums(isObj(deployMeta) ? deployMeta : {}, exact), checksums: 'reconciled' };
    for (const col of ['old_value', 'new_value']) {
      const next = withChecksums(row[col], exact);
      if (!same(next, row[col])) set[col] = next;
    }
  }
  if (!same(deployMeta, row.deploy_meta)) set.deploy_meta = deployMeta;
  if (error !== row.error) set.error = error;
  return Object.keys(set).length ? set : null;
}

function updateSql(table, set) {
  const cols = Object.keys(set);
  const json = new Set(['deploy_meta', 'old_value', 'new_value']);
  const assigns = cols.map((c, i) => `${c} = $${i + 2}${json.has(c) ? '::jsonb' : ''}`).join(', ');
  const params = cols.map((c) => (json.has(c) && set[c] != null ? JSON.stringify(set[c]) : set[c]));
  return { sql: `UPDATE ${table} SET ${assigns} WHERE id = $1`, params };
}

/**
 * Run the reconcile. Never throws for a single row; throws only when a list itself cannot be read (the start-up
 * wrapper catches that). Returns { keyAvailable, code, counts, errors }.
 */
export async function reconcileConfigSecrets({ rekey = false } = {}) {
  const key = gatewayKeyStatus();
  const counts = { checked: 0, encrypted: 0, masked: 0, rekeyed: 0, unchanged: 0, failed: 0, audit: 0 };
  const errors = new Set();

  const { rows: list } = await query(
    rekey
      ? `SELECT id FROM config_versions WHERE content_format IS NULL OR content_format IN ('legacy-plain', 'masked+enc-v1') ORDER BY id`
      : `SELECT id FROM config_versions WHERE content_format IS NULL OR content_format = 'legacy-plain' ORDER BY id`);
  for (const { id } of list) {
    try {
      const kind = await withTransaction(async (tq) => {
        await tq(`SET LOCAL lock_timeout = '5s'`);
        const { rows: [row] } = await tq(
          `SELECT id, tenant_id, provider_id, xml_content, xml_content_enc, content_format, checksum, reason,
                  diff_summary, deploy_meta
             FROM config_versions WHERE id = $1 FOR UPDATE`, [id]);
        if (!row) return undefined;
        const p = planVersionRow(row, { rekey, key });
        if (!p.set) return null;
        const { sql, params } = updateSql('config_versions', p.set);
        await tq(sql, [row.id, ...params]);
        return p.kind;
      });
      if (kind === undefined) continue;
      counts.checked++;
      if (kind) counts[kind]++;
      else counts.unchanged++;
    } catch (err) {
      counts.failed++;
      errors.add(codeOf(err));
    }
  }

  // Audit rows: only those that can hold file text or values (deploy / rollback with meta or an error).
  const { rows: audits } = await query(
    `SELECT id FROM config_audit_log
      WHERE action IN ('deploy', 'rollback', 'preview')
        AND (deploy_meta IS NOT NULL OR error IS NOT NULL OR old_value IS NOT NULL OR new_value IS NOT NULL)
      ORDER BY id`);
  for (const { id } of audits) {
    try {
      const changed = await withTransaction(async (tq) => {
        await tq(`SET LOCAL lock_timeout = '5s'`);
        const { rows: [row] } = await tq(
          `SELECT id, provider_id, version_id, deploy_meta, old_value, new_value, error
             FROM config_audit_log WHERE id = $1 FOR UPDATE`, [id]);
        if (!row) return false;
        let exact = null;
        if (auditHasLegacyChecksums(row) && row.version_id != null) {
          const { rows: [v] } = await tq(
            `SELECT id, tenant_id, xml_content, xml_content_enc, content_format FROM config_versions WHERE id = $1`, [row.version_id]);
          exact = v ? exactContentOrNull(v) : null;
        }
        const set = planAuditRow(row, exact);
        if (!set) return false;
        const { sql, params } = updateSql('config_audit_log', set);
        await tq(sql, [row.id, ...params]);
        return true;
      });
      if (changed) counts.audit++;
    } catch (err) {
      counts.failed++;
      errors.add(`AUDIT_${codeOf(err)}`.slice(0, 40));
    }
  }

  return { keyAvailable: key.available, code: key.available ? null : key.code, counts, errors: [...errors] };
}

/** Rows whose exact copy is not under the current key (for the rekey summary and the diagnostics). */
export async function countConfigVersionsUnderOtherKey(keyId, q = query) {
  const { rows: [r] } = await q(
    `SELECT count(*)::int AS n FROM config_versions
      WHERE content_format = 'masked+enc-v1' AND xml_content_enc IS NOT NULL AND split_part(xml_content_enc, ':', 2) <> $1`,
    [keyId ?? '']);
  return r?.n ?? 0;
}

/** Start-up entry: never throws, never blocks the start-up; logs only codes and counts. */
export async function reconcileConfigSecretsAtStartup() {
  try {
    const r = await reconcileConfigSecrets();
    const changed = r.counts.encrypted + r.counts.masked + r.counts.audit;
    if (r.counts.failed) {
      log.warn({ code: 'CONFIG_SECRETS_RECONCILE_PARTIAL', ...r.counts, errors: r.errors }, 'Config Center history reconcile finished with failures');
    } else if (changed) {
      log.info({ code: 'CONFIG_SECRETS_RECONCILE_OK', ...r.counts }, 'Config Center history reconcile finished');
    }
    if (!r.keyAvailable && r.counts.masked) {
      log.warn({ code: r.code, masked: r.counts.masked },
        'Config Center history was masked without the encryption key (GATEWAY_KEY_FILE): rollback to those versions is no longer available.');
    }
    return r;
  } catch (err) {
    log.warn({ code: 'CONFIG_SECRETS_RECONCILE_FAILED', error: codeOf(err) },
      'Config Center history reconcile could not run; start-up goes on');
    return null;
  }
}
