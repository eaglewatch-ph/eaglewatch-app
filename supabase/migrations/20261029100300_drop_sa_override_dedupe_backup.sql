-- M4 (SA payroll follow-ups, F3): drop the one-off dedupe backup table.
-- 20261002090100 copied the 155 duplicate cell-override rows it deleted into public.sa_payroll_cell_overrides_dedupe_backup_20261002
-- ("drop it once the owner signs off"). It holds real payroll data, is unreachable by sessions (RLS on, no policy, no session grants) and
-- nothing reads it. PROD TIMING: after merge, on its own owner go, after the owner exported the rows to a file OUTSIDE git (hard rule h15).
-- The unique index that keeps cells from stacking again (sa_payroll_cell_overrides_cell_key) must exist: refuse otherwise.
-- DROP TABLE sits inside this DO block: the Supabase MCP apply path refuses a TOP-LEVEL DROP (same note as 20261014140000). lock_timeout is set
-- INSIDE the block (a top-level SET LOCAL is a no-op when a runner applies the file statement by statement): if the table lock cannot be had
-- within 3 s nothing applied; re-apply in a quiet minute.
DO $m4$
DECLARE
  v_live  bigint;
  v_after bigint;
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  IF to_regclass('public.sa_payroll_cell_overrides_cell_key') IS NULL THEN
    RAISE EXCEPTION '20261029100300: unique index missing - refusing to drop the dedupe backup';
  END IF;
  SELECT count(*) INTO v_live FROM public.sa_payroll_cell_overrides;
  DROP TABLE IF EXISTS public.sa_payroll_cell_overrides_dedupe_backup_20261002;   -- no CASCADE: a dependent object stops it
  SELECT count(*) INTO v_after FROM public.sa_payroll_cell_overrides;
  IF to_regclass('public.sa_payroll_cell_overrides_dedupe_backup_20261002') IS NOT NULL THEN
    RAISE EXCEPTION '20261029100300: the backup table still exists after the drop';
  END IF;
  IF v_after <> v_live THEN
    RAISE EXCEPTION '20261029100300: live override count changed % -> %', v_live, v_after;
  END IF;
END $m4$;
