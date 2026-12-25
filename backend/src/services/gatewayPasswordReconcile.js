/**
 * 0-G2 Stage A — start-up reconcile of encrypted trunk passwords (also `npm run gateway:encrypt` / `gateway:rekey`).
 * Plan: FS-ENGINEERING/feature-briefs/enrs-0g2-gateway-password-encryption.md §3 "Backfill runs by itself", §4.
 *
 * For every non-deleted gateway, one short transaction with the row locked (FOR UPDATE, lock_timeout 5 s), so a
 * save running at the same time is never overwritten with an older value:
 *   - plain password set, password_enc empty                          → encrypted          (count: encrypted)
 *   - plain password set, password_enc unreadable or another value    → encrypted again    (count: repaired)
 *     (covers a rollback to older code that changed the password, and a value copied from another row)
 *   - plain password set, password_enc under GATEWAY_KEY_FILE_OLD      → encrypted again    (count: rekeyed)
 *   - rekey only: no plain password, password_enc under the old key    → encrypted again    (count: rekeyed)
 * Fingerprints (deployed_checksum) are never touched in Stage A (see gatewayPassword.js).
 * TODO(0-G2 Stage B): re-key deployed_checksum values that still describe the saved settings.
 * Running it twice changes nothing the second time. Without the key it logs a code and does nothing; it never
 * stops the start-up. One platform audit record with the counts when anything changed.
 *
 * Nothing here logs or prints a row, a parameter, a password or an error object: only counts and error codes.
 * The plain password is never sent to the database in any statement here (only the encrypted value and the
 * fingerprint are).
 */

import { query, withTransaction } from '../db/pool.js';
import { gatewayKeyStatus, decryptSecret, secretKeyId } from './secretBox.js';
import { GATEWAY_PASSWORD_LABEL, encryptGatewayPassword } from './gatewayPassword.js';
import { writeAudit } from './fsServerService.js';
import { logger } from '../infrastructure/logger.js';

const log = logger.forModule('gateway-password-reconcile');

const present = (v) => typeof v === 'string' && v !== '';

/** What to do with one locked row. Pure apart from crypto; returns { enc, kind } (enc null = keep). */
export function planGatewayRow(row, { rekey = false, currentKeyId } = {}) {
  const out = { enc: null, kind: null };
  const ids = { label: GATEWAY_PASSWORD_LABEL, rowId: row.id, tenantId: row.tenant_id };
  if (present(row.password)) {
    if (!present(row.password_enc)) {
      out.enc = encryptGatewayPassword(row.password, row); out.kind = 'encrypted';
    } else {
      let d = null;
      try { d = decryptSecret(row.password_enc, ids); } catch { d = null; }
      if (!d || d.plain !== row.password) { out.enc = encryptGatewayPassword(row.password, row); out.kind = 'repaired'; }
      else if (!d.current) { out.enc = encryptGatewayPassword(row.password, row); out.kind = 'rekeyed'; }
    }
  } else if (rekey && present(row.password_enc) && secretKeyId(row.password_enc) !== currentKeyId) {
    // Encrypted-only value under another key: decrypt (throws → counted as failed, nothing written).
    const d = decryptSecret(row.password_enc, ids);
    out.enc = encryptGatewayPassword(d.plain, row); out.kind = 'rekeyed';
  }

  return out;
}

/**
 * Run the reconcile. Never throws for a single row; throws only when the gateway list itself cannot be read
 * (the start-up wrapper catches that). Returns { skipped, code, counts, errors }.
 */
export async function reconcileGatewayPasswords({ rekey = false, userId = null } = {}) {
  const key = gatewayKeyStatus();
  const counts = { checked: 0, encrypted: 0, repaired: 0, rekeyed: 0, unchanged: 0, failed: 0 };
  if (!key.available) return { skipped: true, code: key.code, counts, errors: [] };

  const { rows: list } = await query(`SELECT id FROM sip_gateways WHERE deleted_at IS NULL ORDER BY id`);
  const errors = new Set();
  for (const { id } of list) {
    try {
      const changed = await withTransaction(async (tq) => {
        await tq(`SET LOCAL lock_timeout = '5s'`);
        const { rows: [row] } = await tq(
          `SELECT id, tenant_id, password, password_enc FROM sip_gateways WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
        if (!row) return null;
        const p = planGatewayRow(row, { rekey, currentKeyId: key.keyId });
        if (p.enc == null) return { kind: null };
        await tq(`UPDATE sip_gateways SET password_enc = $2::text WHERE id = $1`, [row.id, p.enc]);
        return { kind: p.kind };
      });
      if (!changed) continue;
      counts.checked++;
      if (changed.kind) counts[changed.kind]++;
      else counts.unchanged++;
    } catch (err) {
      counts.failed++;
      errors.add(String(err?.code || 'ERROR').slice(0, 40));
    }
  }

  const changedAny = counts.encrypted + counts.repaired + counts.rekeyed > 0;
  if (changedAny) {
    try {
      await writeAudit(query, userId, rekey ? 'gateway.password_rekey' : 'gateway.password_reconcile', 'sip_gateway', null,
        { ...counts, errors: [...errors] }, null);
    } catch (err) {
      errors.add(`AUDIT_${String(err?.code || 'ERROR').slice(0, 30)}`);
    }
  }
  return { skipped: false, code: null, counts, errors: [...errors] };
}

/** Start-up entry: never throws, never blocks the start-up; logs only a code and counts. */
export async function reconcileGatewayPasswordsAtStartup() {
  try {
    const r = await reconcileGatewayPasswords();
    if (r.skipped) {
      log.warn({ code: r.code }, 'Gateway password reconcile skipped: no encryption key (GATEWAY_KEY_FILE). New trunk passwords cannot be saved until it is set.');
    } else if (r.counts.failed) {
      log.warn({ code: 'GATEWAY_PASSWORD_RECONCILE_PARTIAL', ...r.counts, errors: r.errors }, 'Gateway password reconcile finished with failures');
    } else {
      log.info({ code: 'GATEWAY_PASSWORD_RECONCILE_OK', ...r.counts }, 'Gateway password reconcile finished');
    }
    return r;
  } catch (err) {
    log.warn({ code: 'GATEWAY_PASSWORD_RECONCILE_FAILED', error: String(err?.code || 'ERROR').slice(0, 40) },
      'Gateway password reconcile could not run; start-up goes on');
    return null;
  }
}
