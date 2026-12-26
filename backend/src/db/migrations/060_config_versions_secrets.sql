-- Migration 060: secrets in Config Center history — D4 (owner-approved 2026-12-25, "Approve as recommended").
--
-- Plan: FS-ENGINEERING/feature-briefs/enrs-d4-config-center-secrets.md §2.2, §2.8, decision D4-a.
--
-- ADDITIVE ONLY. Two nullable columns on config_versions and a CHECK on the second:
--   1. xml_content_enc TEXT — the EXACT file text of a version, encrypted with the 0-G2 key
--      ("v1:<keyId>:<iv>:<tag>:<ciphertext>", services/secretBox.js, label config_versions.xml_content:v1, bound to
--      the row id and tenant). xml_content itself now holds the text with secret values masked (••••).
--   2. content_format TEXT — 'masked+enc-v1' (masked copy + encrypted exact copy), 'masked' (stored without the
--      key: no exact copy, rollback refused), 'legacy-plain' / NULL (written before D4: xml_content is exact).
-- No row is changed here: the backend's start-up reconcile (and `npm run config:secrets`) masks existing rows.
--
-- Locking: ADD COLUMN without a default only changes the catalogue (no table rewrite). The CHECK validates the
-- (small) table. Both need a short ACCESS EXCLUSIVE lock; lock_timeout stops the migration instead of queueing
-- behind a long transaction (re-run it later; it is idempotent).
--
-- Run this migration BEFORE starting the D4 backend (validateSchema refuses to start without the columns).
--
-- Code rollback: older code never reads or writes these columns (its statements name their columns), so it keeps
-- working — BUT after D4 the history holds masked text: do NOT use Config Center rollback on older code (it would
-- deploy a file with •••• in place of the secrets). See docs/enterprise/BEHAVIOUR_CHANGES.md.
-- Rollback of the schema (only after going back to older code; the encrypted exact copies are lost):
--   BEGIN;
--   ALTER TABLE config_versions DROP CONSTRAINT IF EXISTS config_versions_content_format_check;
--   ALTER TABLE config_versions DROP COLUMN IF EXISTS content_format;
--   ALTER TABLE config_versions DROP COLUMN IF EXISTS xml_content_enc;
--   COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE config_versions ADD COLUMN IF NOT EXISTS xml_content_enc TEXT;
ALTER TABLE config_versions ADD COLUMN IF NOT EXISTS content_format  TEXT;

COMMENT ON COLUMN config_versions.xml_content_enc IS
  'D4: exact file text, AES-256-GCM, bound to this row and tenant (v1:<keyId>:<iv>:<tag>:<ct>). Key: GATEWAY_KEY_FILE, never in the database.';
COMMENT ON COLUMN config_versions.content_format IS
  'D4: masked+enc-v1 | masked (no exact copy) | legacy-plain / NULL (pre-D4, xml_content is exact)';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'config_versions'::regclass AND conname = 'config_versions_content_format_check'
  ) THEN
    ALTER TABLE config_versions ADD CONSTRAINT config_versions_content_format_check
      CHECK (content_format IS NULL OR content_format IN ('masked+enc-v1', 'masked', 'legacy-plain'));
  END IF;
END $$;

COMMIT;
