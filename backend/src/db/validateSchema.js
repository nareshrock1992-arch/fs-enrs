/**
 * Startup schema validator.
 *
 * Checks that every column referenced by mediaLibraryController and
 * recordingController actually exists in PostgreSQL. Fails fast with a
 * clear diagnostic so "column does not exist" never surfaces at runtime.
 *
 * Add a table entry here whenever a new controller references columns that
 * a migration must have added — this catches "controller ahead of schema"
 * at boot rather than at first API call.
 */

import { query } from './pool.js';

const REQUIRED = {
  media_files: [
    'id', 'organization_id', 'uploaded_by_user_id', 'type', 'name',
    'path_or_uri', 'size_bytes', 'is_active', 'created_at', 'deleted_at',
    // Added by migration 007:
    'category', 'fs_path', 'is_deployed', 'deployed_at', 'description',
    'duration_sec', 'tenant_id',
    // Added by migration 022:
    'sample_rate', 'channels', 'codec', 'bitrate_kbps', 'checksum',
    'version', 'tags', 'notes', 'usage_count',
    // Added by migration 024:
    'updated_at',
    // Added by migration 025:
    'waveform_peaks',
  ],
  recordings: [
    'id', 'recording_type', 'conference_room', 'recording_path', 'recording_file',
    'relative_path', 'waveform_peaks',
    'status', 'started_at', 'ended_at', 'tenant_id', 'created_at', 'updated_at',
    'deleted_at',
  ],
  // Migration 057 (0e tenant audit): every audit writer names this column, so new code must not run without it.
  audit_logs: ['id', 'action', 'entity_type', 'details', 'created_at', 'tenant_id'],
  // Migration 062 (W0 PR-A): wrong-PIN counting and lockout; the PIN guard must not run without it.
  pin_attempts: ['id', 'service_type', 'configuration_id', 'tenant_id', 'caller_key', 'outcome', 'locked_until',
    'created_at', 'cleared_at'],
  // Migrations 054 (0-G1 gateway safety), 055 (global gateway names) and 059 (0-G2 encrypted trunk
  // passwords): new code must not run without them.
  sip_gateways: [
    'id', 'tenant_id', 'name', 'host', 'password', 'is_active', 'is_default_outbound', 'deleted_at',
    'sip_profile', 'deploy_state', 'deploy_message', 'deployed_file', 'deployed_checksum', 'config_version',
    'name_key', 'runtime_released_at', 'password_enc',
  ],
  freeswitch_servers: [
    'id', 'name', 'deployment_model', 'connection_mode', 'adopted_at', 'deleted_at',
  ],
  gateway_ownership_grants: [
    'id', 'server_id', 'sip_profile', 'approved_by', 'approved_on', 'recorded_by', 'revoked_at',
  ],
  sip_gateway_versions: [
    'id', 'gateway_id', 'tenant_id', 'version', 'snapshot', 'file_name', 'checksum', 'outcome',
  ],
  // Migration 060 (D4 secrets in Config Center): masked history + encrypted exact copy.
  config_versions: [
    'id', 'tenant_id', 'provider_id', 'xml_content', 'checksum', 'diff_summary', 'deploy_meta', 'is_active',
    'xml_content_enc', 'content_format',
  ],
  // Migration 061 (0d sessions and revocation): every authenticated request reads this table.
  user_sessions: [
    'sid', 'user_id', 'tenant_id', 'created_at', 'last_active_at', 'expires_at', 'ip', 'user_agent',
    'browser', 'os', 'device', 'refresh_hash', 'prev_refresh_hash', 'rotation_salt', 'rotated_at', 'ended_at', 'end_kind',
    'ended_by', 'end_reason', 'live_exception_at',
  ],
  // Migration 056 (0c IVR files on the managed-file writer): the IVR deploy records its state here.
  fs_managed_files: [
    'id', 'server_id', 'module', 'kind', 'file_path', 'checksum', 'state', 'backup_path', 'message',
    'deployed_by', 'deployed_at', 'updated_at',
  ],
};

export async function validateSchema() {
  let failed = false;

  for (const [table, cols] of Object.entries(REQUIRED)) {
    let rows;
    try {
      ({ rows } = await query(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1`,
        [table]
      ));
    } catch (err) {
      console.error(`[schema] Cannot query information_schema: ${err.message}`);
      failed = true;
      continue;
    }

    const existing = new Set(rows.map(r => r.column_name));

    // Table doesn't exist yet
    if (existing.size === 0) {
      console.error(`[schema] FATAL: table "${table}" does not exist.`);
      console.error('[schema] Run: cd backend && node src/db/migrate.js');
      failed = true;
      continue;
    }

    const missing = cols.filter(c => !existing.has(c));
    if (missing.length > 0) {
      console.error(
        `[schema] FATAL: table "${table}" is missing columns: ${missing.join(', ')}`
      );
      console.error('[schema] Run: cd backend && node src/db/migrate.js');
      failed = true;
    }
  }

  if (failed) {
    process.exit(1);
  }

  console.log('[schema] Startup schema validation passed.');
}
