-- Migration 061: tracked sign-in sessions and revocation — 0d PR 1 (owner-approved 2026-12-26, "Approve as recommended").
--
-- Plan: FS-ENGINEERING/feature-briefs/enrs-0d-sessions-revocation.md §2, §2a, decisions D0d-1 … D0d-6.
--
-- 1. New table user_sessions: one row per sign-in (several devices side by side). Access and refresh tokens carry
--    its sid; every request checks the row (ended / expired / idle, user and tenant state). The refresh secret is
--    stored only as a SHA-256 hash (refresh_hash), the previous one for the 30 s rotation grace (prev_refresh_hash).
--    live_exception_at: when the D0d-3 live-emergency exception was first used (audited once per session).
--    rotation_salt: random per session; the next refresh secret is derived from a subkey of JWT_REFRESH_SECRET,
--    this salt and the presented secret, so deriving it needs the server key AND the database AND an old cookie.
-- 2. users.refresh_token_hash is CLEARED (the column stays, unused). Every refresh cookie issued before this
--    migration stops working, also after a rollback to older code (D0d-5: everyone signs in once more).
--
-- Locking: CREATE TABLE / INDEX on a new, empty table; the UPDATE takes row locks on users rows that still hold a
-- hash. lock_timeout stops the migration instead of queueing behind a long transaction (re-run it later; idempotent).
--
-- Run this migration BEFORE starting the 0d backend (validateSchema refuses to start without the table).
--
-- Rollback (only after going back to older code; everyone signs in again either way):
--   BEGIN;
--   DROP TABLE IF EXISTS user_sessions;
--   COMMIT;
-- (users.refresh_token_hash is not restored: old cookies stay invalid by design.)

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS user_sessions (
  sid               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           INT          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id         INT          REFERENCES tenants(id) ON DELETE SET NULL,   -- NULL = SUPER_ADMIN
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  last_active_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  expires_at        TIMESTAMPTZ  NOT NULL,
  ip                INET,
  user_agent        VARCHAR(512),
  browser           VARCHAR(32),
  os                VARCHAR(32),
  device            VARCHAR(16),
  refresh_hash      VARCHAR(64)  NOT NULL,
  prev_refresh_hash VARCHAR(64),
  rotation_salt     VARCHAR(32)  NOT NULL,                                    -- random per session; part of the rotation key
  rotated_at        TIMESTAMPTZ,
  ended_at          TIMESTAMPTZ,
  end_kind          VARCHAR(16),
  ended_by          INT          REFERENCES users(id) ON DELETE SET NULL,
  end_reason        VARCHAR(64),
  live_exception_at TIMESTAMPTZ
);

COMMENT ON TABLE user_sessions IS
  '0d: one row per sign-in. Tokens carry sid; refresh_hash / prev_refresh_hash are SHA-256 of the refresh secret (never the secret).';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'user_sessions'::regclass AND conname = 'user_sessions_end_kind_check') THEN
    ALTER TABLE user_sessions ADD CONSTRAINT user_sessions_end_kind_check
      CHECK (end_kind IS NULL OR end_kind IN ('signed_out', 'expired', 'idle', 'ended', 'revoked', 'reuse'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'user_sessions'::regclass AND conname = 'user_sessions_ended_check') THEN
    ALTER TABLE user_sessions ADD CONSTRAINT user_sessions_ended_check
      CHECK ((ended_at IS NULL) = (end_kind IS NULL));
  END IF;
END $$;

-- A database that already ran an earlier draft of 061 (without rotation_salt) still gets the column: added
-- nullable, existing rows get a random salt, then NOT NULL. Idempotent (no-op once the column is filled).
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS rotation_salt VARCHAR(32);
UPDATE user_sessions SET rotation_salt = replace(gen_random_uuid()::text, '-', '') WHERE rotation_salt IS NULL;
ALTER TABLE user_sessions ALTER COLUMN rotation_salt SET NOT NULL;

-- Cut-offs (all sessions of a user / of a tenant) and the Active sessions list touch live rows only.
CREATE INDEX IF NOT EXISTS idx_user_sessions_user_live   ON user_sessions (user_id)        WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_user_sessions_tenant_live ON user_sessions (tenant_id)      WHERE ended_at IS NULL;
-- 10-minute job: live sessions past their maximum or idle limit.
CREATE INDEX IF NOT EXISTS idx_user_sessions_expiry_live ON user_sessions (expires_at)     WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_user_sessions_idle_live   ON user_sessions (last_active_at) WHERE ended_at IS NULL;
-- Daily purge of history older than 90 days.
CREATE INDEX IF NOT EXISTS idx_user_sessions_ended       ON user_sessions (ended_at)       WHERE ended_at IS NOT NULL;

-- D0d-5 / §2a.8: pre-0d refresh cookies must never work again, also on older code after a rollback.
UPDATE users SET refresh_token_hash = NULL WHERE refresh_token_hash IS NOT NULL;

COMMIT;
