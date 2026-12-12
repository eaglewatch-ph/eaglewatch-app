-- Rollback for 20261220100000_doc201_month_end_list.sql (#2048): the nightly freeze goes back to the 20261015120000 body (counts only, no list), verbatim; the
-- repair and the private helper are dropped. A HAND-RUN script for the owner. It is NOT a migration: never applied by the pipeline, `supabase db push` or replay.
-- Run it in the Supabase SQL editor or with plain `psql -f <this file>` as a role that owns the objects (postgres). It carries its OWN BEGIN ... COMMIT, so it is
-- atomic however it is run: a raised guard or any failed step aborts the transaction and the final COMMIT then rolls everything back. Do NOT run it through
-- apply_migration, `supabase db push` or replay.
--
-- WHEN TO USE. Only if the new freeze must come out (it fails, or holds the source tables too long). Effect: from the next nightly run a month is frozen with counts
-- only, as before. The table doc201_expired_history_items, the doc201_expired_history_months detail_* columns, doc201_expired_items_asof and doc201_month_end_list
-- STAY: a month already frozen keeps its list, and the page keeps reading it. A month from 2026-11 frozen from now on has detail_status NULL: the Monthly history
-- card shows it as 'list not saved' (amber note, no list link) with a Rebuild button for editors. That button FAILS while rolled back (doc201_rebuild_expired_items is
-- dropped; it answers 'Could not rebuild the list') and works again once the feature is rolled forward. A month left 'unavailable' can likewise no longer be repaired
-- by the button: rebuild it by hand first if wanted.
-- The run-result rows already written for job doc201-freeze-expired-history stay (cron_run_results / history); the rolled-back freeze writes no more.
--
-- WHAT IT DOES, in ONE transaction:
--   0. REFUSES (raises, changes nothing) if the freeze is missing. A re-run is harmless (the drops are IF EXISTS).
--   1. Re-creates doc201_freeze_expired_history from 20261015120000 (e): body, comment and the service_role-only grants, verbatim.
--   2. Drops doc201_rebuild_expired_items(date, uuid) and doc201_month_items_write(date, date) (the old freeze no longer calls them).
--   3. Re-checks it (no helper reference in the body, ACL, the repair gone) and raises if anything is off.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard_month_end_list_rollback$
DECLARE
  v_src text := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.doc201_freeze_expired_history(date)'));
BEGIN
  IF v_src IS NULL THEN
    RAISE EXCEPTION 'month_end_list rollback: doc201_freeze_expired_history(date) is missing (nothing changed)';
  END IF;
END
$guard_month_end_list_rollback$;

-- ---------------------------------------------------------------------------
-- 1. the freeze: the 20261015120000 (e) body, comment and grants, verbatim
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_freeze_expired_history(
  p_today date DEFAULT ((now() AT TIME ZONE 'Asia/Manila')::date)
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_month   date;
  v_next    date;
  v_method  text;
  v_added   integer;
  v_frozen  integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('doc201_freeze_expired_history'));

  FOR v_month IN
    SELECT gs::date
    FROM generate_series(
           '2026-01-01'::timestamp,
           date_trunc('month', p_today::timestamp) - interval '1 month',
           interval '1 month') gs
    WHERE NOT EXISTS (
      SELECT 1 FROM public.doc201_expired_history_months fm WHERE fm.month = gs::date
    )
    ORDER BY 1
  LOOP
    v_next := (v_month + interval '1 month')::date;
    v_method := CASE WHEN p_today < v_next + 3 THEN 'month-end' ELSE 'catch-up' END;

    INSERT INTO public.doc201_expired_history_months (month, method)
    VALUES (v_month, v_method)
    ON CONFLICT (month) DO NOTHING;
    GET DIAGNOSTICS v_added = ROW_COUNT;
    CONTINUE WHEN v_added = 0;

    INSERT INTO public.doc201_expired_history_snapshots (month, detachment_id, doc_key, expired_count)
    SELECT v_month, a.det_id, a.doc_key, a.expired_count::integer
    FROM public.doc201_expired_counts_asof(v_next) a
    WHERE a.expired_count > 0;

    v_frozen := v_frozen + 1;
  END LOOP;

  RETURN v_frozen;
END
$$;

COMMENT ON FUNCTION public.doc201_freeze_expired_history(date) IS
  'Freezes every closed month from 2026-01 up to the month before p_today that has no marker row: writes the marker and the non-zero as-of counts. Idempotent, never rewrites a frozen month, returns the number of months frozen. Scheduled nightly as doc201-freeze-expired-history.';

REVOKE ALL ON FUNCTION public.doc201_freeze_expired_history(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_freeze_expired_history(date) TO service_role;

-- ---------------------------------------------------------------------------
-- 2. the repair and the private helper
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.doc201_rebuild_expired_items(date, uuid);
DROP FUNCTION IF EXISTS public.doc201_month_items_write(date, date);

-- ---------------------------------------------------------------------------
-- 3. postcondition
-- ---------------------------------------------------------------------------
DO $verify_month_end_list_rollback$
DECLARE
  problems text[] := ARRAY[]::text[];
BEGIN
  IF position('doc201_month_items_write' IN (SELECT p.prosrc FROM pg_proc p WHERE p.oid = 'public.doc201_freeze_expired_history(date)'::regprocedure)) > 0 THEN
    problems := problems || 'the freeze still calls the helper'::text;
  END IF;
  IF has_function_privilege('anon', 'public.doc201_freeze_expired_history(date)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.doc201_freeze_expired_history(date)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.doc201_freeze_expired_history(date)', 'EXECUTE') THEN
    problems := problems || 'the freeze ACL is not service_role only'::text;
  END IF;
  IF to_regprocedure('public.doc201_rebuild_expired_items(date, uuid)') IS NOT NULL OR to_regprocedure('public.doc201_month_items_write(date, date)') IS NOT NULL THEN
    problems := problems || 'the repair or the helper still exists'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'month_end_list rollback postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_month_end_list_rollback$;

COMMIT;
