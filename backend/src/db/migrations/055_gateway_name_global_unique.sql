-- Migration 055: one FreeSWITCH gateway name per server, across all tenants (0-G1, owner decision 5).
--
-- Business rule (FS-ENGINEERING/feature-briefs/GLOBAL_GATEWAY_NAME_UNIQUENESS.md, approved 2026-12-24):
-- FreeSWITCH has one gateway namespace per instance and FS-ENRS runs one FreeSWITCH server, so a
-- gateway name (compared case-insensitively, ASCII only) may belong to one tenant at a time.
--
--   name_key             lower(name COLLATE "C") — ASCII-only lower-casing, same on every database locale
--   runtime_released_at  set only by D-2 gateway clean-up, when a deleted gateway no longer holds its
--                        FreeSWITCH name (its file was removed, or the tenant's re-created gateway took it over)
--
-- "Holding set": rows that hold a runtime name = active rows, plus deleted rows that were ever deployed
-- (last_deployed_at IS NOT NULL — the file may still run on FreeSWITCH) and are not released yet.
--   * sip_gateways_runtime_name_unique  one ACTIVE row per name_key (any tenant)
--   * sip_gateways_holding_needs_tenant every row in the holding set has a tenant (no NULL bypass)
--   * sip_gateways_runtime_name_owner   rows of the holding set with one name_key all belong to ONE tenant:
--                                       another tenant is refused, the same tenant may re-create the name
-- The old per-tenant index sip_gateways_active_name_unique (046) stays.
--
-- Existing records are never renamed, deleted, merged or changed: if any would break a rule, the migration
-- stops with the gateway ids and rolls back completely (051 pattern); remediation is a separate, reviewed step.
-- Needs the trusted contrib extension btree_gist (no superuser needed when the app user owns the database).
--
-- Idempotent (IF NOT EXISTS / pg_constraint guards). Rollback (no data change; the extension is kept):
--   ALTER TABLE sip_gateways DROP CONSTRAINT IF EXISTS sip_gateways_runtime_name_owner,
--                            DROP CONSTRAINT IF EXISTS sip_gateways_holding_needs_tenant;
--   DROP INDEX IF EXISTS sip_gateways_runtime_name_unique;
--   ALTER TABLE sip_gateways DROP COLUMN IF EXISTS runtime_released_at, DROP COLUMN IF EXISTS name_key;

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS btree_gist;
EXCEPTION WHEN OTHERS THEN
  RAISE EXCEPTION '[055] The PostgreSQL extension btree_gist could not be installed (nothing was changed): %. It is a standard contrib extension; ask the database administrator to make it available.', SQLERRM;
END $$;

ALTER TABLE sip_gateways
  ADD COLUMN IF NOT EXISTS name_key TEXT GENERATED ALWAYS AS (lower(name COLLATE "C")) STORED;

ALTER TABLE sip_gateways
  ADD COLUMN IF NOT EXISTS runtime_released_at TIMESTAMPTZ;

DO $$
DECLARE
  dup_active   TEXT;
  dup_tenants  TEXT;
  null_tenant  TEXT;
  gone_tenant  TEXT;
  bad_name     TEXT;
  del_tenant   TEXT;
BEGIN
  -- Two active gateways with one name (any tenant, case-insensitive).
  SELECT string_agg(ids, '; ') INTO dup_active FROM (
    SELECT array_agg(id ORDER BY id)::text AS ids FROM sip_gateways
     WHERE deleted_at IS NULL
     GROUP BY name_key HAVING COUNT(*) > 1) d;
  -- One name held by more than one tenant (active or deleted-but-deployed rows).
  SELECT string_agg(ids, '; ') INTO dup_tenants FROM (
    SELECT array_agg(id ORDER BY id)::text AS ids FROM sip_gateways
     WHERE deleted_at IS NULL OR (last_deployed_at IS NOT NULL AND runtime_released_at IS NULL)
     GROUP BY name_key HAVING COUNT(DISTINCT tenant_id) > 1) d;
  -- Rows of the holding set without a tenant, or whose tenant row is missing.
  SELECT string_agg(id::text, ', ' ORDER BY id) INTO null_tenant FROM sip_gateways
   WHERE (deleted_at IS NULL OR (last_deployed_at IS NOT NULL AND runtime_released_at IS NULL))
     AND tenant_id IS NULL;
  SELECT string_agg(g.id::text, ', ' ORDER BY g.id) INTO gone_tenant FROM sip_gateways g
   WHERE (g.deleted_at IS NULL OR (g.last_deployed_at IS NOT NULL AND g.runtime_released_at IS NULL))
     AND g.tenant_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM tenants t WHERE t.id = g.tenant_id);
  -- Names the create form would refuse (characters, length, the reserved "_all_").
  SELECT string_agg(id::text, ', ' ORDER BY id) INTO bad_name FROM sip_gateways
   WHERE (deleted_at IS NULL OR (last_deployed_at IS NOT NULL AND runtime_released_at IS NULL))
     AND (name !~ '^[A-Za-z0-9_-]{1,64}$' OR name_key = '_all_');

  IF dup_active IS NOT NULL OR dup_tenants IS NOT NULL OR null_tenant IS NOT NULL
     OR gone_tenant IS NOT NULL OR bad_name IS NOT NULL THEN
    RAISE EXCEPTION '[055] Existing gateways must be resolved first (nothing was changed). Active gateways sharing a name: %. Gateway names held by more than one tenant: %. Gateways without a tenant: %. Gateways whose tenant is missing: %. Gateways with a name FreeSWITCH cannot use: %. See docs/enterprise/BEHAVIOUR_CHANGES.md (gateway names).',
      COALESCE(dup_active, 'none'), COALESCE(dup_tenants, 'none'), COALESCE(null_tenant, 'none'),
      COALESCE(gone_tenant, 'none'), COALESCE(bad_name, 'none');
  END IF;

  -- Information only: gateways of soft-deleted tenants keep holding their names (their files may still run).
  SELECT string_agg(g.id::text, ', ' ORDER BY g.id) INTO del_tenant FROM sip_gateways g
    JOIN tenants t ON t.id = g.tenant_id AND t.deleted_at IS NOT NULL
   WHERE g.deleted_at IS NULL OR (g.last_deployed_at IS NOT NULL AND g.runtime_released_at IS NULL);
  IF del_tenant IS NOT NULL THEN
    RAISE NOTICE '[055] Gateways of deleted tenants keep their names reserved until their files are removed: %', del_tenant;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS sip_gateways_runtime_name_unique
  ON sip_gateways (name_key) WHERE deleted_at IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'sip_gateways'::regclass AND conname = 'sip_gateways_holding_needs_tenant') THEN
    ALTER TABLE sip_gateways ADD CONSTRAINT sip_gateways_holding_needs_tenant
      CHECK (tenant_id IS NOT NULL
             OR (deleted_at IS NOT NULL AND (last_deployed_at IS NULL OR runtime_released_at IS NOT NULL)));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'sip_gateways'::regclass AND conname = 'sip_gateways_runtime_name_owner') THEN
    ALTER TABLE sip_gateways ADD CONSTRAINT sip_gateways_runtime_name_owner
      EXCLUDE USING gist (name_key WITH =, tenant_id WITH <>)
      WHERE (deleted_at IS NULL OR (last_deployed_at IS NOT NULL AND runtime_released_at IS NULL));
  END IF;
END $$;

COMMENT ON COLUMN sip_gateways.name_key IS
  'FreeSWITCH runtime name key: lower(name COLLATE "C"). One tenant per key in the holding set (migration 055).';
COMMENT ON COLUMN sip_gateways.runtime_released_at IS
  'Set only by D-2 gateway clean-up: this deleted gateway no longer holds its FreeSWITCH name (migration 055).';
COMMENT ON INDEX sip_gateways_runtime_name_unique IS
  'One active gateway per FreeSWITCH name on the platform, any tenant (migration 055).';
COMMENT ON CONSTRAINT sip_gateways_runtime_name_owner ON sip_gateways IS
  'Active and deleted-but-deployed gateways sharing a name belong to one tenant (migration 055).';
COMMENT ON CONSTRAINT sip_gateways_holding_needs_tenant ON sip_gateways IS
  'A gateway that holds a FreeSWITCH name must have a tenant (migration 055).';

COMMIT;
