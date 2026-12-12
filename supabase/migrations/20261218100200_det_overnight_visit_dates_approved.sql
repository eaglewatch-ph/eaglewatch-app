-- 20261218100200_det_overnight_visit_dates_approved.sql
--
-- DATA migration (its own, SEPARATE owner go, after 20261218100100): dates the OVERNIGHT detachment inspections the owner approved row by
-- row. The backfill never dates an overnight row by itself (it is an inference: filing day - 1 -> filing day when time_out is not after
-- the filing clock, otherwise filing day -> filing day + 1, and it can move the whole credit into the previous payroll period).
--
-- THE APPROVED LIST HOLDS ONE ROW (owner 2026-11-19, from the live listing after schema 20261218100000): det c089fb8d, which this file
-- WRITES on production (visit_date, end_date, time_spent_mins). Its dates were corrected by the owner from the generator's proposal
-- (11-13 -> 11-14) to the filing night (11-14 -> 11-15). It is a no-op only where that row is absent (replay, local stacks). Tuples come
-- from docs/superpowers/plans/2026-11-17-det-undatable-rows.sql block (c), one per approved row, BELOW the sentinel tuple (the sentinel
-- fixes the column types and is filtered out). Tuple = (table, row id, visit_date, end_date, time_in, time_out, submitted_at). The DMC
-- inventory's approved_overnight CTE carries the same rows.
--
-- TIME SPENT (owner decision 2026-11-17): a row it dates also gets time_spent_mins = the span in minutes, computed as the app derives it
-- (visitSpan -> computeDurationMins: (end_date - visit_date) * 1440 + end minute - start minute, seconds ignored; for an overnight row
-- time_out + 24 h - time_in). The previous value is logged (prev/new_time_spent_mins) and restored by the rollback.
--
-- A row is updated only if it is STILL undated and its time_in, time_out and submitted_at equal the approved values (an admin who dated
-- or corrected it in the meantime wins), and never a row holding a 24:00 time (the CHECK would refuse it; the listing shows it as time_24h). Each change is logged in det_visit_backfill_log with category 'overnight_approved' and the same
-- conditional rollback as 20261218100100 applies. Idempotent. No RAISE: a prod UUID list in this file must not trip lint:replay rule B,
-- and a row that no longer matches is simply skipped (the log shows what changed).

DO $ap$
DECLARE
  v_t        text;
  v_approved jsonb;
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '60s', true);

  SELECT coalesce(jsonb_agg(to_jsonb(v)), '[]'::jsonb) INTO v_approved
    FROM (VALUES
      (NULL::text, NULL::uuid, NULL::date, NULL::date, NULL::time, NULL::time, NULL::timestamptz)   -- sentinel: keep first
      -- owner-approved rows go below this line, one tuple per row, each starting with a comma (the generator prints it that way)
      -- owner 2026-11-19: the one overnight_proposed row, approved with dates corrected from the rule's proposal (11-13 -> 11-14) to the
      -- filing night (filed 23:58, 2 min before time_out 00:00): visit 11-14 23:50 -> 11-15 00:00, 10 min, same 11-01..11-15 period.
      ,('sa_inspections_det','c089fb8d-8a4a-4069-a9f0-fa3827552f15'::uuid,'2026-11-14'::date,'2026-11-15'::date,'23:50:00'::time,'00:00:00'::time,'2026-11-14 15:58:38.209471+00'::timestamptz)
    ) v(tbl, id, visit_date, end_date, time_in, time_out, submitted_at)
   WHERE v.tbl IS NOT NULL;

  FOREACH v_t IN ARRAY ARRAY['sa_inspections_det', 'sa_inspections_planet_sports_det'] LOOP
    EXECUTE format($q$
      WITH ap AS (
        SELECT * FROM jsonb_to_recordset($1)
          AS a(tbl text, id uuid, visit_date date, end_date date, time_in time, time_out time, submitted_at timestamptz)
         WHERE a.tbl = %1$L
      ), cand AS (
        SELECT t.id, t.time_spent_mins AS prev_mins FROM public.%1$I t JOIN ap ON t.id = ap.id
         WHERE t.visit_date IS NULL
           AND t.time_in = ap.time_in AND t.time_out = ap.time_out AND t.submitted_at = ap.submitted_at
           AND t.time_in < time '24:00' AND t.time_out < time '24:00'
           FOR UPDATE OF t
      ), upd AS (
        UPDATE public.%1$I t
           SET visit_date = ap.visit_date, end_date = ap.end_date,
               time_spent_mins = ((ap.end_date - ap.visit_date) * 1440
                                + (extract(hour FROM t.time_out) * 60 + extract(minute FROM t.time_out))
                                - (extract(hour FROM t.time_in) * 60 + extract(minute FROM t.time_in)))::int
          FROM ap, cand
         WHERE t.id = ap.id AND t.id = cand.id
        RETURNING t.id, t.time_in, t.time_out, t.submitted_at, t.visit_date, t.end_date, cand.prev_mins, t.time_spent_mins
      )
      INSERT INTO public.det_visit_backfill_log
        (migration, tbl, row_id, category, prev_visit_date, prev_end_date, new_visit_date, new_end_date, time_in, time_out, submitted_at,
         prev_time_spent_mins, new_time_spent_mins)
      SELECT '20261218100200', %1$L, id, 'overnight_approved', NULL, NULL, visit_date, end_date, time_in, time_out, submitted_at, prev_mins, time_spent_mins FROM upd
    $q$, v_t) USING v_approved;
  END LOOP;
END $ap$;
