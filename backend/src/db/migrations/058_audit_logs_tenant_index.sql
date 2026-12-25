-- Migration 058 (Batch 2 / 0e): index for the tenant audit view. ONE statement on purpose: CREATE INDEX
-- CONCURRENTLY cannot run inside a transaction, and the runner sends a file as one query (a multi-statement
-- query is an implicit transaction). CONCURRENTLY does not block audit writes while it builds.
-- Partial: only tenant rows are indexed, so on an existing table (all NULL) the build adds no entries.
-- If a build is interrupted it can leave an INVALID index: DROP INDEX CONCURRENTLY idx_audit_tenant_time; and re-run.
-- Rollback: DROP INDEX CONCURRENTLY IF EXISTS idx_audit_tenant_time;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_tenant_time ON audit_logs (tenant_id, created_at DESC) WHERE tenant_id IS NOT NULL
