-- Migration 054: gateway ownership and safe deployment state (0-G1, work package 2).
--
-- Design approved by the owner 2026-12-24:
--   FS-ENGINEERING/feature-briefs/enrs-0g1-migration-054-design.md (incl. M-1, M-2).
--
-- ADDITIVE ONLY. Nothing existing is dropped, renamed or rewritten:
--   * sip_gateways keeps every existing column and value (name, password, ids, ...),
--     so ENS/ERS references (sip_gateway, gateway_override, sip_gateway_id, gateway_id,
--     campaign gateway_name) and live calls are unaffected.
--   * Existing gateways get sip_profile = 'external' (what the code hard-codes today).
--   * The only data write is deploy_state = 'legacy' for gateways deployed before 054.
-- No FreeSWITCH file is touched (migrations never touch disk).
-- No freeswitch_servers row is created (M-1): a SUPER_ADMIN records the model and adopts
-- the existing gateway files before the next gateway deploy.
-- No password is copied anywhere (M-2): sip_gateway_versions refuses a snapshot that
-- carries a password.
-- Code rollback is safe: old code ignores the new tables/columns; new columns have defaults.
-- Idempotent: every statement is IF NOT EXISTS / guarded.

BEGIN;

-- Never queue live gateway lookups (ENS/ERS dialling) behind this migration for long:
-- if sip_gateways is busy, fail fast (whole migration rolls back) and simply run it again.
SET LOCAL lock_timeout = '5s';

-- ── 1. The one FreeSWITCH server (platform level, no tenant) ────────────────
CREATE TABLE IF NOT EXISTS freeswitch_servers (
  id                SERIAL       PRIMARY KEY,
  name              VARCHAR(64)  NOT NULL,
  deployment_model  CHAR(1)      NOT NULL CHECK (deployment_model IN ('A', 'B')),
  connection_mode   CHAR(1)      NOT NULL DEFAULT 'L' CHECK (connection_mode = 'L'),
  adopted_at        TIMESTAMPTZ,
  created_by        INT          REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ
);
-- One active server only (D2a; multi-node is out of scope by the frozen spec).
CREATE UNIQUE INDEX IF NOT EXISTS freeswitch_servers_single_active
  ON freeswitch_servers ((true)) WHERE deleted_at IS NULL;

COMMENT ON TABLE freeswitch_servers IS
  '0-G1: the single FreeSWITCH server FS-ENRS manages; deployment_model A = customer-owned, B = dedicated. Platform level, SUPER_ADMIN only.';

-- ── 2. Customer ownership grants (Model A), per server + SIP profile ────────
CREATE TABLE IF NOT EXISTS gateway_ownership_grants (
  id           SERIAL        PRIMARY KEY,
  server_id    INT           NOT NULL REFERENCES freeswitch_servers(id) ON DELETE RESTRICT,
  sip_profile  VARCHAR(64)   NOT NULL CHECK (sip_profile ~ '^[A-Za-z0-9_.-]{1,64}$' AND sip_profile NOT IN ('.', '..')),
  approved_by  VARCHAR(200)  NOT NULL CHECK (length(btrim(approved_by)) > 0),
  approved_on  DATE          NOT NULL,
  reference    VARCHAR(200),
  recorded_by  INT           NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  recorded_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  revoked_at   TIMESTAMPTZ,
  revoked_by   INT           REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS gateway_grants_active
  ON gateway_ownership_grants (server_id, sip_profile) WHERE revoked_at IS NULL;

COMMENT ON TABLE gateway_ownership_grants IS
  '0-G1 (D2b): customer approval for FS-ENRS to manage gateway files in one SIP profile. Revoke by setting revoked_at; rows are kept for audit.';

-- ── 3. sip_gateways: new columns (defaults keep old INSERTs working) ────────
ALTER TABLE sip_gateways
  ADD COLUMN IF NOT EXISTS sip_profile VARCHAR(64) NOT NULL DEFAULT 'external'
    CHECK (sip_profile ~ '^[A-Za-z0-9_.-]{1,64}$' AND sip_profile NOT IN ('.', '..'));
ALTER TABLE sip_gateways
  ADD COLUMN IF NOT EXISTS deploy_state VARCHAR(16) NOT NULL DEFAULT 'never'
    CHECK (deploy_state IN ('never', 'legacy', 'saved', 'deployed', 'failed', 'refused'));
ALTER TABLE sip_gateways ADD COLUMN IF NOT EXISTS deploy_message    TEXT;
ALTER TABLE sip_gateways ADD COLUMN IF NOT EXISTS deployed_file     VARCHAR(255);
ALTER TABLE sip_gateways
  ADD COLUMN IF NOT EXISTS deployed_checksum CHAR(64)
    CHECK (deployed_checksum IS NULL OR deployed_checksum ~ '^[0-9a-f]{64}$');
ALTER TABLE sip_gateways ADD COLUMN IF NOT EXISTS config_version    INT NOT NULL DEFAULT 0;

-- Backfill: gateways deployed before 054 may have a file with the old name on disk;
-- they must be adopted (M-1). Guarded, so a re-run changes nothing.
UPDATE sip_gateways
   SET deploy_state = 'legacy'
 WHERE deploy_state = 'never'
   AND last_deployed_at IS NOT NULL;

COMMENT ON COLUMN sip_gateways.sip_profile IS
  '0-G1: SIP profile the gateway file belongs to; existing gateways = external (unchanged behaviour).';
COMMENT ON COLUMN sip_gateways.deploy_state IS
  '0-G1: never | legacy (deployed before 054, needs adoption) | saved | deployed | failed | refused.';

-- ── 4. Gateway version history (tenant-owned, append-only, no secrets) ──────
CREATE TABLE IF NOT EXISTS sip_gateway_versions (
  id           BIGSERIAL     PRIMARY KEY,
  gateway_id   INT           NOT NULL REFERENCES sip_gateways(id) ON DELETE NO ACTION,
  tenant_id    INT           REFERENCES tenants(id) ON DELETE CASCADE,
  version      INT           NOT NULL CHECK (version >= 1),
  snapshot     JSONB         NOT NULL
                 CHECK (jsonb_typeof(snapshot) = 'object' AND NOT (snapshot ? 'password')),
  file_name    VARCHAR(255)  NOT NULL CHECK (file_name ~ '^enrs_gw_[0-9]+\.xml$'),
  checksum     CHAR(64)      NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  backup_ref   VARCHAR(255),
  outcome      VARCHAR(16)   NOT NULL CHECK (outcome IN ('deployed', 'failed', 'restored')),
  message      TEXT,
  deployed_by  INT           REFERENCES users(id) ON DELETE SET NULL,
  deployed_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  UNIQUE (gateway_id, version)
);
CREATE INDEX IF NOT EXISTS idx_sip_gateway_versions_gateway
  ON sip_gateway_versions (gateway_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_sip_gateway_versions_tenant
  ON sip_gateway_versions (tenant_id);

COMMENT ON TABLE sip_gateway_versions IS
  '0-G1: one row per gateway deploy/restore. snapshot never contains the password (M-2); the file text lives only in the 0600 backup file.';

-- Tenant boundary at database level: a version row always carries its gateway's tenant.
-- A supplied tenant_id that differs is refused; a missing one is filled in.
-- History is append-only: rows cannot be changed after insert. The one exception is the
-- database itself clearing deployed_by when that user is deleted (ON DELETE SET NULL).
CREATE OR REPLACE FUNCTION sip_gateway_versions_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  gw_tenant INT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.deployed_by IS NULL
       AND (to_jsonb(NEW) - 'deployed_by') = (to_jsonb(OLD) - 'deployed_by') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'sip_gateway_versions is append-only (0-G1)'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT tenant_id INTO gw_tenant FROM sip_gateways WHERE id = NEW.gateway_id;
  IF NEW.tenant_id IS NULL THEN
    NEW.tenant_id := gw_tenant;
  ELSIF gw_tenant IS DISTINCT FROM NEW.tenant_id THEN
    RAISE EXCEPTION 'sip_gateway_versions.tenant_id must match the gateway''s tenant (0-G1)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS sip_gateway_versions_guard ON sip_gateway_versions;
CREATE TRIGGER sip_gateway_versions_guard
  BEFORE INSERT OR UPDATE ON sip_gateway_versions
  FOR EACH ROW EXECUTE FUNCTION sip_gateway_versions_guard();

COMMIT;
