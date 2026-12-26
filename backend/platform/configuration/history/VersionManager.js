import { query, withTransaction } from '../../../src/db/pool.js';
import { maskText, maskDiffLines, maskDeep } from '../secrets/secretFields.js';
import { CONTENT_FORMAT, encryptVersionContent, versionKeyAvailable } from '../secrets/versionSecrets.js';
import { gatewayKeyStatus } from '../../../src/services/secretBox.js';

/**
 * VersionManager — CRUD for config_versions.
 *
 * One row per deploy. Only one row per provider is marked is_active = true
 * at any time (the most recently deployed version).
 *
 * D4 (secrets): xmlContent passed in is the EXACT file text. The row stores it masked in xml_content (searchable,
 * safe to show) and, when the encryption key is loaded, encrypted in xml_content_enc (bound to the new row id and
 * tenant: INSERT, then UPDATE in the same transaction). diff_summary and deploy_meta are stored masked.
 * Read methods never return xml_content_enc to callers outside this module except getVersion (rollback, diff).
 */
export class VersionManager {

  /**
   * Create a new version snapshot and mark it as the active version.
   * Any previously active version for this provider is deactivated inside
   * the same transaction.
   *
   * @param {object} opts
   * @returns {Promise<number>} id of the created row
   */
  async createVersion(opts) {
    const {
      tenantId,
      providerId,
      filePath,
      xmlContent,
      checksum,
      deployedBy,
      reason,
      backupPath,
      diffSummary,
      changedKeys,
      deployMeta,
    } = opts;

    const exact     = String(xmlContent);
    const withKey   = versionKeyAvailable();
    const format    = withKey ? CONTENT_FORMAT.ENCRYPTED : CONTENT_FORMAT.MASKED;

    return withTransaction(async (tq) => {
      // Deactivate the current active version for this tenant+provider.
      await tq(
        `UPDATE config_versions
         SET is_active = false
         WHERE provider_id = $1
           AND tenant_id IS NOT DISTINCT FROM $2
           AND is_active = true`,
        [providerId, tenantId ?? null]
      );

      // Compute next version number scoped to this tenant+provider so each
      // tenant has its own independent sequence starting at 1.
      const { rows: [{ max_ver }] } = await tq(
        `SELECT COALESCE(MAX(version_num), 0) AS max_ver
         FROM config_versions
         WHERE provider_id = $1
           AND tenant_id IS NOT DISTINCT FROM $2`,
        [providerId, tenantId ?? null]
      );

      const versionNum = Number(max_ver) + 1;

      const { rows: [{ id }] } = await tq(
        `INSERT INTO config_versions
           (tenant_id, provider_id, file_path, version_num, xml_content,
            checksum, deployed_by, reason, is_active, backup_path,
            diff_summary, changed_keys, deploy_meta, content_format)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$10,$11,$12,$13)
         RETURNING id`,
        [
          tenantId   ?? null,
          providerId,
          filePath,
          versionNum,
          maskText(exact, providerId),
          checksum,
          deployedBy ?? null,
          maskText(reason ?? null, providerId),
          backupPath ?? null,
          maskDiffLines(diffSummary ?? null, providerId),
          changedKeys ? JSON.stringify(changedKeys) : null,
          deployMeta  ? JSON.stringify(maskDeep(deployMeta, providerId)) : null,
          format,
        ]
      );

      // The exact copy is bound to this row id, so it is written once the id exists (same transaction).
      if (withKey) {
        await tq(`UPDATE config_versions SET xml_content_enc = $2::text WHERE id = $1`,
          [id, encryptVersionContent(exact, { id, tenantId: tenantId ?? null })]);
      }

      return id;
    });
  }

  /**
   * Return paginated version history for a provider, newest first.
   * @param {string} providerId
   * @param {object} opts
   * @returns {Promise<Array>}
   */
  async getHistory(providerId, { limit = 20, offset = 0, tenantId } = {}) {
    const { rows } = await query(
      `SELECT cv.id, cv.provider_id, cv.file_path, cv.version_num,
              cv.checksum, cv.deployed_at, cv.reason, cv.is_active,
              cv.backup_path, cv.diff_summary, cv.changed_keys, cv.content_format,
              split_part(cv.xml_content_enc, ':', 2) AS enc_key_id,
              (strpos(cv.xml_content, '••••') > 0) AS has_mask,
              u.full_name AS deployed_by_name, u.email AS deployed_by_email
       FROM config_versions cv
       LEFT JOIN users u ON u.id = cv.deployed_by
       WHERE cv.provider_id = $1
         AND cv.tenant_id IS NOT DISTINCT FROM $2
       ORDER BY cv.deployed_at DESC
       LIMIT $3 OFFSET $4`,
      [providerId, tenantId ?? null, limit, offset]
    );
    // D4: masked again on the way out (rows written before the start-up reconcile ran). rollback_available tells
    // the UI whether an exact copy this server can read exists: not for 'masked' rows (stored without the key),
    // not for encrypted rows under a key that is not loaded (by key id — nothing is decrypted here).
    const key = gatewayKeyStatus();
    const loaded = new Set([key.keyId, key.oldKeyId].filter(Boolean));
    return rows.map(({ enc_key_id: encKeyId, has_mask: hasMask, ...r }) => ({
      ...r,
      reason:       maskText(r.reason, providerId),
      diff_summary: maskDiffLines(r.diff_summary, providerId),
      rollback_available: r.content_format === CONTENT_FORMAT.ENCRYPTED ? loaded.has(encKeyId || null)
        : r.content_format === CONTENT_FORMAT.MASKED ? false
        : hasMask !== true,
    }));
  }

  /**
   * Return a single version including its xml_content (for rollback/diff).
   * tenantId is required to prevent cross-tenant version access.
   * @param {number} versionId
   * @param {number|null} tenantId
   * @returns {Promise<object|null>}
   */
  async getVersion(versionId, tenantId) {
    const { rows } = await query(
      `SELECT cv.*, u.full_name AS deployed_by_name, u.email AS deployed_by_email
       FROM config_versions cv
       LEFT JOIN users u ON u.id = cv.deployed_by
       WHERE cv.id = $1
         AND cv.tenant_id IS NOT DISTINCT FROM $2`,
      [versionId, tenantId ?? null]
    );
    return rows[0] ?? null;
  }

  /**
   * Return the currently active version for a provider — D4: identity only (no file text, no diff, no meta).
   * @param {string} providerId
   * @param {number|null} tenantId
   * @returns {Promise<{id, provider_id, version_num, deployed_at, checksum, content_format, is_active}|null>}
   */
  async getActiveVersion(providerId, tenantId) {
    const { rows } = await query(
      `SELECT id, provider_id, version_num, deployed_at, checksum, content_format, is_active FROM config_versions
       WHERE provider_id = $1
         AND tenant_id IS NOT DISTINCT FROM $2
         AND is_active = true
       LIMIT 1`,
      [providerId, tenantId ?? null]
    );
    return rows[0] ?? null;
  }
}

export const versionManager = new VersionManager();
