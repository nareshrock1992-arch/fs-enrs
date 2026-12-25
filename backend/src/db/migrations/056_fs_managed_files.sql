-- Migration 056: deploy state of the FreeSWITCH files FS-ENRS manages (0c, owner decision C-D5, 2026-12-25).
--
-- Plan: FS-ENGINEERING/feature-briefs/ENRS_EXECUTION_PLAN_2026-12-25.md §4 / §6 (C-D5 approved).
--
-- ADDITIVE ONLY. One new table, nothing existing is changed:
--   * ivr_flow_deployments, ivr_flows and every gateway table keep their columns and values.
--   * No row is created: the IVR deploy writes its rows (enrs_ivr.xml, ivr_executor.lua) from the next deploy on.
--   * Gateways are not moved here (they keep their own columns from 054); they may use this table later.
-- No FreeSWITCH file is touched (migrations never touch disk). No file content and no secret is stored:
-- only the path, the checksum from the file's ownership marker, the backup's path and plain-words messages.
--
-- One row per file path (FS-ENRS manages one FreeSWITCH server; multi-node is out of scope by the frozen spec —
-- with several servers the key becomes (server, path)).
--   state, message                         the latest deploy attempt for this file
--   checksum, backup_path, deployed_by/at  the latest write that stayed on disk
-- States: deployed (written and loaded) · written_not_loaded (FreeSWITCH did not answer the reload) ·
--         refused (nothing changed) · restored (a failed deploy put the previous file back) · failed.
--
-- Code rollback is safe: older code never reads this table.
-- Idempotent (IF NOT EXISTS). Rollback (no other data depends on it):  DROP TABLE IF EXISTS fs_managed_files;

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS fs_managed_files (
  id           BIGSERIAL     PRIMARY KEY,
  server_id    INT           REFERENCES freeswitch_servers(id) ON DELETE SET NULL,
  module       VARCHAR(32)   NOT NULL CHECK (module ~ '^[a-z][a-z0-9_-]{0,31}$'),
  kind         VARCHAR(32)   NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_-]{0,31}$'),
  file_path    VARCHAR(512)  NOT NULL CHECK (file_path ~ '^/' AND file_path !~ '(^|/)\.\.(/|$)' AND file_path !~ '[[:cntrl:]]'),
  checksum     CHAR(64)      CHECK (checksum ~ '^[0-9a-f]{64}$'),
  state        VARCHAR(24)   NOT NULL CHECK (state IN ('deployed', 'written_not_loaded', 'refused', 'restored', 'failed')),
  backup_path  VARCHAR(512)  CHECK (backup_path ~ '^/' AND backup_path !~ '(^|/)\.\.(/|$)' AND backup_path !~ '[[:cntrl:]]'),
  message      TEXT          CHECK (length(message) <= 4000),
  deployed_by  INT           REFERENCES users(id) ON DELETE SET NULL,
  deployed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS fs_managed_files_path_unique ON fs_managed_files (file_path);
CREATE INDEX IF NOT EXISTS fs_managed_files_module_kind ON fs_managed_files (module, kind);

COMMENT ON TABLE fs_managed_files IS
  '0c: deploy state of FreeSWITCH files FS-ENRS manages (IVR: enrs_ivr.xml, ivr_executor.lua). One row per path; no file content, no secret. Platform level, no tenant (the IVR files are shared by all tenants).';
COMMENT ON COLUMN fs_managed_files.state IS
  'Latest deploy attempt: deployed | written_not_loaded | refused | restored | failed (migration 056).';
COMMENT ON COLUMN fs_managed_files.checksum IS
  'sha256 from the ownership marker of the latest FS-ENRS write that stayed on disk (migration 056).';

COMMIT;
