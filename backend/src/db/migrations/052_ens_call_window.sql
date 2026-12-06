-- Migration 052: ENS "When to call" (M4c — business hours shared with the contact center)
-- call_window: 'any'   = call at once, day and night (default — every existing row keeps
--                         today's behaviour)
--              'hours' = calls and retries wait for the opening hours of schedule_id
-- schedule_id: fs-cc business-hours schedule id (another application's database, so no
--              foreign key). NULL unless call_window = 'hours' (enforced by the API).
-- Phone-triggered (emergency) blasts always call at once, whatever call_window says.
-- Idempotent: ADD COLUMN IF NOT EXISTS.

BEGIN;

ALTER TABLE ens_configurations
  ADD COLUMN IF NOT EXISTS call_window VARCHAR(10) NOT NULL DEFAULT 'any'
      CHECK (call_window IN ('any','hours')),
  ADD COLUMN IF NOT EXISTS schedule_id INT NULL;

COMMIT;
