-- 20261225100100_inspection_entry_guards.sql
--
-- Two database guards behind the inspection entry forms (#2327 double-tap duplicates, #2332 SP 24:00).
--
--   1. SP 24:00 (table-wide): sp_visit_span_valid on sa_inspections_sp + sa_inspections_planet_sports_sp is re-added with
--      `start_time < 24:00` and `end_time < 24:00` OUTSIDE the dated/legacy disjunction, so neither a dated nor an undated (legacy, both dates
--      NULL) row can carry 24:00 (the legacy arm had no time bounds; the det tables already bound both arms, 20261218100000). NULL legacy
--      times stay valid. The body is otherwise verbatim from 20261104120000.
--   2. Det visit index: a partial UNIQUE index uq_<table>_sa_visit_once on sa_inspections_det + sa_inspections_planet_sports_det,
--        (sa_id, detachment_id, visit_date, time_in, time_out) WHERE deleted_at IS NULL AND visit_date IS NOT NULL
--      refuses a second LIVE copy of one SA's visit to one site at the same date and times. "Same time" is exactly equal stored `time`
--      values (the forms post HH:MM; a direct write at 09:00:01 vs 09:00:02 stays distinct). end_date is not in the key (the dated CHECK
--      allows only one positive <= 12 h reading per start/end). sa_id leads: never across SAs, so joint visits by two SAs are untouched.
--      NULL sa_id / detachment_id rows are never collapsed (NULLs are distinct in a unique index); undated and trashed rows are outside it.
--      Guarantee: uniqueness holds for live dated rows with a known SA and site. A collision answers 23505 on the index name; the app maps
--      it to "you already filed this" (never to success by itself).
--
-- SP store-visit uniqueness is NOT here (issue #2429: the owner defines what one store inspection is).
-- merge_detachment (20260717160000, no app caller) aborts with 23505 if one SA has the same date+times at both the source and the
-- destination site: such twins must be resolved before a merge. Restoring a trashed det twin that now collides is refused with the same
-- 23505 (the Trash action shows fixed copy).
--
-- Numbering: this file sits above PR A's 20261225100000; whichever of the two merges second re-checks its stamp is still the newest.
-- No function, grant or RLS change (definer / invoker lints N/A).
--
-- LOCKS: the CHECK swap takes ACCESS EXCLUSIVE on the two SP tables and scans them once; CREATE UNIQUE INDEX blocks writes on the two det
-- tables while it builds (a few thousand rows in total: milliseconds). One DO block sets lock_timeout (3 s) and transaction_timeout (20 s)
-- INSIDE it (a top-level SET LOCAL is a no-op when the file is applied statement by statement); if a wait times out nothing applied,
-- re-apply in a quiet minute; every statement is idempotent. A live duplicate would fail the index build: pre-check (read-only) first.
-- Additive: SAFE BEFORE the code deploys (old code shows the loser of a collision a raw error instead of filing a copy).
-- Rollback: DROP INDEX public.uq_sa_inspections_det_sa_visit_once, public.uq_sa_inspections_planet_sports_det_sa_visit_once; re-add
--   sp_visit_span_valid on both SP tables without the two 24:00 bounds (body of 20261104120000).

DO $guards$
DECLARE
  v_t text;
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  FOREACH v_t IN ARRAY ARRAY['sa_inspections_sp', 'sa_inspections_planet_sports_sp'] LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS sp_visit_span_valid', v_t);
    EXECUTE format($c$ALTER TABLE public.%I ADD CONSTRAINT sp_visit_span_valid CHECK (
      (
        (visit_date IS NULL AND end_date IS NULL)
        OR (visit_date IS NOT NULL AND end_date IS NOT NULL AND start_time IS NOT NULL AND end_time IS NOT NULL
            AND end_date BETWEEN visit_date AND visit_date + 1
            AND ((end_date - visit_date) * 1440 + extract(epoch FROM (end_time - start_time)) / 60) > 0
            AND ((end_date - visit_date) * 1440 + extract(epoch FROM (end_time - start_time)) / 60) <= 720)
      )
      AND (start_time IS NULL OR start_time < time '24:00')
      AND (end_time IS NULL OR end_time < time '24:00')
    )$c$, v_t);
  END LOOP;

  FOREACH v_t IN ARRAY ARRAY['sa_inspections_det', 'sa_inspections_planet_sports_det'] LOOP
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I ON public.%I (sa_id, detachment_id, visit_date, time_in, time_out) WHERE deleted_at IS NULL AND visit_date IS NOT NULL',
      'uq_' || v_t || '_sa_visit_once', v_t);
    EXECUTE format('COMMENT ON INDEX public.%I IS %L', 'uq_' || v_t || '_sa_visit_once',
      'One live dated visit per SA, site, date and exact start/end times (#2327). Trashed and undated rows and NULL sa_id / detachment_id are outside it; joint visits by different SAs are allowed. 20261225100100.');
  END LOOP;
END $guards$;
