-- Migration 057: tenant of an audit record (Batch 2 / 0e, owner-approved 2026-12-25).
--
-- Plan: FS-ENGINEERING/feature-briefs/ENRS_BATCH2_EMERGENCY_FIXES.md
--
-- ADDITIVE ONLY. Existing rows are not changed and not back-filled: they keep tenant_id NULL, and NULL rows
-- are shown to the Super Admin only. The writers fill the column from the next write on, always with the
-- tenant that owns the affected object (taken from the database) or the caller's own signed-token tenant.
--
-- Locking (checked 2026-12-25): ADD COLUMN without a default only changes the catalogue (no table rewrite);
-- the foreign key is added NOT VALID, so no existing row is scanned (every existing value is NULL anyway).
-- Both need a short ACCESS EXCLUSIVE lock; lock_timeout stops the migration instead of queueing behind a
-- long transaction (re-run it later; it is idempotent). The index is migration 058 (CONCURRENTLY, no write lock).
--
-- Code rollback is safe: older code never reads or writes this column (its INSERTs name their columns).
-- Rollback:  ALTER TABLE audit_logs DROP COLUMN IF EXISTS tenant_id;   (also drops the FK and the 058 index)

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS tenant_id INT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_logs_tenant_id_fkey') THEN
    ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_tenant_id_fkey
      FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE SET NULL NOT VALID;
  END IF;
END $$;

COMMIT;
