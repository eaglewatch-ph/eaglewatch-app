-- 20261218100100_det_inspection_visit_dates_backfill.sql
--
-- DATA migration (its own owner go): dates the old Detachment Inspections (sa_inspections_det, sa_inspections_planet_sports_det) that
-- can be dated WITHOUT inference, so SA payroll starts crediting them (plan docs/superpowers/plans/2026-11-17-det-inspection-payroll-dates.md,
-- D6 + D7). Needs 20261218100000 (the columns and the span CHECK) and runs AFTER the code that reads visit_date is live.
--
-- RULE (owner decision 2026-11-17). visit date = the Manila date of submitted_at (sd). An undated row (visit_date IS NULL at APPLY time)
-- with time_in and time_out set, time_in < time_out and a span <= 12 h gets visit_date = end_date = sd and is credited time_in -> time_out
-- in full, whatever the filing clock (SAs file mid-visit with an expected time out; the form accepts a time_out later than now). Soft-deleted
-- rows are dated too.
-- TIME SPENT (owner decision 2026-11-17): Time Spent is now derived from the time_in -> time_out span (the form box is gone), so on every row
-- it dates the backfill ALSO overwrites time_spent_mins with the span in minutes, computed exactly as the app derives it for new and edited
-- rows (visitSpan -> computeDurationMins: whole minutes, seconds ignored; same-day here, so end_min - start_min). About 18 old rows held a
-- time_spent_mins that disagreed with their span; the old value is kept in the log for the rollback. NOT dated here, left for the owner / an admin ("Add visit dates"):
--   overnight_proposed  time_out < time_in, span <= 12 h: an inference (it can move the credit into the previous payroll period), so the
--                       owner approves rows one by one (migration 20261218100200); det_visit_dates_from_filing proposes the dates.
--   exceptions          missing_times, time_24h (a time_in or time_out of 24:00: the det_visit_span_valid CHECK refuses it on a dated row),
--                       zero_span (time_in = time_out), span_over_12h: no proposal.
-- Assumption: the report was filed the day the visit happened; a visit filed days late is dated to its filing day.
--
-- WHAT IT CREATES: public.det_visit_dates_from_filing(timestamptz, time, time) (the rule as a pure function, for the owner listing and the
-- tests), and public.det_visit_backfill_log (one row per row it changed, with before/after values, incl. prev/new time_spent_mins): RLS on, no policies, no session-role
-- grants, intentionally unreachable (hard rules h27/h29); only the postgres/service connection reads it.
-- CANDIDATES are decided at apply time from the target row's OWN columns, per table: a locking SELECT ... FOR UPDATE (the previous
-- time_spent_mins is read from the locked, current row version) feeds one UPDATE. Under READ COMMITTED a row an admin dated in the meantime
-- fails the re-evaluated `visit_date IS NULL` and is skipped, so the log holds exactly the rows changed.
--
-- Idempotent (a second run changes nothing and logs nothing); a no-op on empty replay databases. No prod UUIDs, no top-level RAISE
-- (lint:replay rule B); the one assertion is skip-when-zero and holds on any database.
--
-- ROLLBACK (owner go, run as postgres; restores only rows whose current values still equal the logged ones, so a row an admin corrected
-- after the backfill is left alone; idempotent):
--   UPDATE public.sa_inspections_det t SET visit_date = l.prev_visit_date, end_date = l.prev_end_date, time_spent_mins = l.prev_time_spent_mins
--     FROM public.det_visit_backfill_log l
--    WHERE l.tbl = 'sa_inspections_det' AND l.row_id = t.id
--      AND t.visit_date IS NOT DISTINCT FROM l.new_visit_date AND t.end_date IS NOT DISTINCT FROM l.new_end_date
--      AND t.time_spent_mins IS NOT DISTINCT FROM l.new_time_spent_mins
--      AND t.time_in IS NOT DISTINCT FROM l.time_in AND t.time_out IS NOT DISTINCT FROM l.time_out;
--   (the same for sa_inspections_planet_sports_det with l.tbl = 'sa_inspections_planet_sports_det')
--
-- Effect on approved payrolls: det rows were never in any stored fingerprint, so only periods holding a newly dated row change (drift
-- card "approved payroll changed after approval" where the fingerprint is current; SUBMITTED payrolls must be sent back). The pre-backfill
-- DMC inventory (docs/superpowers/plans/2026-11-17-det-backfill-dmc-inventory.sql) lists which.

CREATE OR REPLACE FUNCTION public.det_visit_dates_from_filing(p_submitted_at timestamptz, p_time_in time, p_time_out time)
RETURNS TABLE(visit_date date, end_date date, category text, proposed_visit_date date, proposed_end_date date)
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = ''
AS $fn$
  SELECT CASE WHEN c.cat IS NULL THEN c.sd END,
         CASE WHEN c.cat IS NULL THEN c.sd END,
         c.cat,
         CASE WHEN c.cat = 'overnight_proposed' THEN CASE WHEN p_time_out <= c.sc THEN c.sd - 1 ELSE c.sd END END,
         CASE WHEN c.cat = 'overnight_proposed' THEN CASE WHEN p_time_out <= c.sc THEN c.sd ELSE c.sd + 1 END END
    FROM (
      SELECT (p_submitted_at AT TIME ZONE 'Asia/Manila')::date AS sd,
             (p_submitted_at AT TIME ZONE 'Asia/Manila')::time AS sc,
             CASE
               WHEN p_time_in IS NULL OR p_time_out IS NULL THEN 'missing_times'
               WHEN p_time_in >= time '24:00' OR p_time_out >= time '24:00' THEN 'time_24h'
               WHEN p_time_in = p_time_out THEN 'zero_span'
               WHEN (CASE WHEN p_time_out > p_time_in THEN p_time_out - p_time_in
                          ELSE p_time_out - p_time_in + interval '24 hours' END) > interval '12 hours' THEN 'span_over_12h'
               WHEN p_time_out < p_time_in THEN 'overnight_proposed'
             END AS cat
    ) c;
$fn$;
COMMENT ON FUNCTION public.det_visit_dates_from_filing(timestamptz, time, time) IS
  'The det visit-date backfill rule (20261218100100): category NULL = dated by the migration (same-day, <= 12 h, visit_date = end_date = Manila date of submitted_at); overnight_proposed carries a proposal the owner must approve; the other categories are exceptions. Twin of lib/sa-inspections/det-visit.ts deriveDetVisitFromFiling.';
REVOKE ALL ON FUNCTION public.det_visit_dates_from_filing(timestamptz, time, time) FROM PUBLIC, anon, authenticated;

-- table-grant-ok: det_visit_backfill_log — an audit log of the backfill for the conditional rollback; unreachable by sessions on purpose (RLS on, no policy, no session grants), read by hand with the postgres/service connection.
CREATE TABLE IF NOT EXISTS public.det_visit_backfill_log (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  applied_at      timestamptz NOT NULL DEFAULT now(),
  migration       text NOT NULL,
  tbl             text NOT NULL,
  row_id          uuid NOT NULL,
  category        text NOT NULL,
  prev_visit_date date,
  prev_end_date   date,
  new_visit_date  date NOT NULL,
  new_end_date    date NOT NULL,
  prev_time_spent_mins int,
  new_time_spent_mins  int,
  time_in         time,
  time_out        time,
  submitted_at    timestamptz NOT NULL
);
ALTER TABLE public.det_visit_backfill_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.det_visit_backfill_log FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.det_visit_backfill_log_id_seq FROM PUBLIC, anon, authenticated;
COMMENT ON TABLE public.det_visit_backfill_log IS
  'Exactly what the det visit-date backfill (20261218100100) and the owner-approved overnight rows (20261218100200) changed, with before/after values, for the conditional rollback. Intentionally unreachable: RLS on, no policies, no session-role grants.';

DO $bf$
DECLARE
  v_t text;
  v_left bigint;
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '60s', true);
  FOREACH v_t IN ARRAY ARRAY['sa_inspections_det', 'sa_inspections_planet_sports_det'] LOOP
    EXECUTE format($q$
      WITH cand AS (
        SELECT id, time_spent_mins AS prev_mins FROM public.%1$I
         WHERE visit_date IS NULL
           AND time_in IS NOT NULL AND time_out IS NOT NULL
           AND time_in < time_out
           AND (time_out - time_in) <= interval '12 hours'
           AND time_in < time '24:00' AND time_out < time '24:00'
           FOR UPDATE
      ), upd AS (
        UPDATE public.%1$I t
           SET visit_date = (t.submitted_at AT TIME ZONE 'Asia/Manila')::date,
               end_date   = (t.submitted_at AT TIME ZONE 'Asia/Manila')::date,
               time_spent_mins = ((extract(hour FROM t.time_out) * 60 + extract(minute FROM t.time_out))
                                - (extract(hour FROM t.time_in) * 60 + extract(minute FROM t.time_in)))::int
          FROM cand
         WHERE t.id = cand.id
        RETURNING t.id, t.time_in, t.time_out, t.submitted_at, t.visit_date, t.end_date, cand.prev_mins, t.time_spent_mins
      )
      INSERT INTO public.det_visit_backfill_log
        (migration, tbl, row_id, category, prev_visit_date, prev_end_date, new_visit_date, new_end_date, time_in, time_out, submitted_at,
         prev_time_spent_mins, new_time_spent_mins)
      SELECT '20261218100100', %2$L, id, 'same_day', NULL, NULL, visit_date, end_date, time_in, time_out, submitted_at, prev_mins, time_spent_mins FROM upd
    $q$, v_t, v_t);
    -- skip-when-zero: holds on an empty replay database and on prod alike
    EXECUTE format($q$ SELECT count(*) FROM public.%I
                        WHERE visit_date IS NULL AND time_in IS NOT NULL AND time_out IS NOT NULL
                          AND time_in < time_out AND (time_out - time_in) <= interval '12 hours'
                          AND time_in < time '24:00' AND time_out < time '24:00' $q$, v_t) INTO v_left;
    IF v_left > 0 THEN
      RAISE EXCEPTION 'det visit backfill left % same-day candidate rows undated in %', v_left, v_t;
    END IF;
  END LOOP;
END $bf$;
