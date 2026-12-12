-- 20261008160000_drop_bulk_set_detachment_status.sql
--
-- Drops the pre-termination-guard bulk status RPC. 20261007140000 replaced it with set_detachment_status /
-- undo_detachment_status_batch and kept the old function only for the rollback window of #1358 (spec
-- 2026-10-07-termination-date-guard §3.6/§5). No app code, test or script calls it (checked 2026-10-08).
--
-- Rollback: re-run the CREATE + GRANTs from 20260601120001_bulk_set_detachment_status.sql, the search_path ALTER from
-- 20260601140000_advisor_function_hardening.sql, and the anon REVOKE from 20260916123000. Note the old function
-- bypasses the termination-date guard's intent settings — the trigger would still refuse an undated terminate.
--
-- replay-ok: catalog-only DROP; no row data, no uuid literals.

BEGIN;
DROP FUNCTION IF EXISTS public.bulk_set_detachment_status(uuid[], text);
DO $$
BEGIN
  IF to_regprocedure('public.bulk_set_detachment_status(uuid[], text)') IS NOT NULL THEN
    RAISE EXCEPTION 'bulk_set_detachment_status still exists';
  END IF;
END $$;
COMMIT;
