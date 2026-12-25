-- Migration 059: encrypted SIP gateway (trunk) passwords — 0-G2 Stage A (owner-approved 2026-12-25).
--
-- Plan: FS-ENGINEERING/feature-briefs/enrs-0g2-gateway-password-encryption.md §3, §4 row A.
--
-- ADDITIVE ONLY.
--   1. sip_gateways.password_enc TEXT — "v1:<keyId>:<iv>:<tag>:<ciphertext>" (services/secretBox.js). Filled by
--      every save that sets a password and by the start-up reconcile (needs GATEWAY_KEY_FILE). The plain
--      `password` column is NOT changed here (Stage A keeps it; clearing it is Stage B, a separate approval).
--   2. The version-history snapshot CHECK (054, M-2) also refuses a `password_enc` key: history never holds
--      the encrypted value either.
--
-- Locking: ADD COLUMN without a default only changes the catalogue (no table rewrite). Re-adding the snapshot
-- CHECK validates sip_gateway_versions (no code writes it yet; normally empty). Both need a short ACCESS
-- EXCLUSIVE lock; lock_timeout stops the migration instead of queueing behind a long transaction (re-run it
-- later; it is idempotent).
--
-- Code rollback is safe: older code never reads or writes password_enc (its statements name their columns)
-- and keeps using the plain column; on return to this version the start-up reconcile re-encrypts any
-- password that older code changed.
-- Rollback (only after going back to older code):
--   BEGIN;
--   ALTER TABLE sip_gateway_versions DROP CONSTRAINT IF EXISTS sip_gateway_versions_snapshot_check;
--   ALTER TABLE sip_gateway_versions ADD CONSTRAINT sip_gateway_versions_snapshot_check
--     CHECK (jsonb_typeof(snapshot) = 'object' AND NOT (snapshot ? 'password'));
--   ALTER TABLE sip_gateways DROP COLUMN IF EXISTS password_enc;
--   COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE sip_gateways ADD COLUMN IF NOT EXISTS password_enc TEXT;

COMMENT ON COLUMN sip_gateways.password_enc IS
  '0-G2: trunk password, AES-256-GCM, bound to this row and tenant (v1:<keyId>:<iv>:<tag>:<ct>). Key: GATEWAY_KEY_FILE, never in the database.';

-- The 054 snapshot CHECK was declared inline (named by PostgreSQL, normally sip_gateway_versions_snapshot_check).
-- Every CHECK on the table that guards the password key is dropped and the extended one added under the fixed
-- name, so a re-run (or a database where the name differs) ends in the same state.
DO $$
DECLARE
  rel regclass := to_regclass('sip_gateway_versions');
  con record;
BEGIN
  IF rel IS NULL THEN
    RETURN;
  END IF;
  FOR con IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = rel AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%''password''%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', rel, con.conname);
  END LOOP;
  EXECUTE format(
    'ALTER TABLE %s ADD CONSTRAINT sip_gateway_versions_snapshot_check CHECK ('
    || 'jsonb_typeof(snapshot) = ''object'' AND NOT (snapshot ? ''password'') AND NOT (snapshot ? ''password_enc''))',
    rel);
END $$;

COMMIT;
