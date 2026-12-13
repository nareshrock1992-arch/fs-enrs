-- Migration 053: hide contact-center recordings that were wrongly registered by fs-enrs.
--
-- Until this fix, the ESL RECORD_STOP handler registered EVERY recording on the
-- shared FreeSWITCH as an fs-enrs recording (type 'ERS' by default). The contact
-- center writes <recordings_dir>/cc/<uuid>.wav, so its calls showed up in the
-- fs-enrs Recordings list. The handler now ignores them; this removes the rows
-- already created.
--
-- Rule: soft delete only (deleted_at = now(), like DELETE /recordings/:id).
-- Rows matched: relative_path starts with 'cc/' OR recording_path contains '/cc/',
-- AND the file is not under an fs-enrs module folder (ers/ ens/ ivr/ manual/ conf/),
-- AND the row is not linked to an ERS incident or ENS campaign (never guessed away).
-- FILES ARE NEVER TOUCHED — this only updates database rows; nothing in fs-enrs
-- deletes a file because its row is soft-deleted.
-- Idempotent: a second run matches no rows (deleted_at IS NULL filter).

BEGIN;

DO $$
DECLARE
  n_hidden INTEGER := 0;
BEGIN
  IF to_regclass('public.recordings') IS NULL THEN
    RAISE NOTICE '[053] recordings table not present — nothing to do';
    RETURN;
  END IF;

  UPDATE recordings
     SET deleted_at = now(),
         updated_at = now()
   WHERE deleted_at IS NULL
     AND (relative_path LIKE 'cc/%' OR recording_path LIKE '%/cc/%')
     AND COALESCE(relative_path, '') !~ '^(ers|ens|ivr|manual|conf)/'
     AND recording_path !~ '/recordings/(ers|ens|ivr|manual|conf)/'
     AND incident_uuid IS NULL
     AND campaign_id   IS NULL;
  GET DIAGNOSTICS n_hidden = ROW_COUNT;

  RAISE NOTICE '[053] contact-center recordings hidden from fs-enrs (soft delete, files kept): %', n_hidden;
END $$;

COMMIT;
