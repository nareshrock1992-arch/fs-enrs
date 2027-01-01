-- Migration 062: wrong-PIN counting and lockout for the ENS operator PIN — W0 PR-A (owner-approved 2026-12-28,
-- "Approve PR-A").
--
-- Plan: FS-ENGINEERING/feature-briefs/pbx-w0-pr-a-pin-security.md §5 (blocker B-1). Blockers B-2 / B-9 (ERS PIN,
-- ERS caller check) were superseded by the owner decision of 2026-12-31: ERS invocation is open to anyone and never
-- writes here. 'ERS' stays allowed in service_type only so the table shape does not depend on that product rule.
--
-- ADDITIVE ONLY: one new table, no change to any existing table or row.
--   pin_attempts — one row per explicit wrong PIN (outcome FAILED), one row per lockout (outcome LOCKOUT, with
--   locked_until) and at most one row a day per caller whose PIN was accepted (outcome PASSED: the "known caller"
--   record that keeps that caller out of the attack queue — review round 3). Never holds the PIN or the digits that were entered. caller_key is the normalised caller number
--   ('anonymous' when the call carried none). cleared_at is set on FAILED / LOCKOUT rows by a correct PIN (that
--   caller's rows) or by a Super Admin "Clear PIN lockouts" (the service's rows); cleared rows no longer count.
--   PASSED rows are never cleared; they only count for 90 days.
--   Read and written only by services/pinGuard.js.
--
-- Rollback (older code never reads this table):
--   BEGIN; DROP TABLE IF EXISTS pin_attempts;
--          DELETE FROM schema_migrations WHERE version = '062_pin_attempts.sql'; COMMIT;

BEGIN;

CREATE TABLE IF NOT EXISTS pin_attempts (
  id               BIGSERIAL    PRIMARY KEY,
  service_type     VARCHAR(8)   NOT NULL CHECK (service_type IN ('ENS', 'ERS')),
  configuration_id INT          NOT NULL,
  tenant_id        INT,
  caller_key       VARCHAR(40)  NOT NULL,
  outcome          VARCHAR(16)  NOT NULL CHECK (outcome IN ('FAILED', 'LOCKOUT', 'PASSED')),
  locked_until     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  cleared_at       TIMESTAMPTZ,
  CHECK (outcome <> 'LOCKOUT' OR locked_until IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_pin_attempts_caller
  ON pin_attempts (service_type, configuration_id, caller_key, created_at DESC) WHERE cleared_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pin_attempts_service
  ON pin_attempts (service_type, configuration_id, created_at DESC) WHERE cleared_at IS NULL;

COMMIT;
