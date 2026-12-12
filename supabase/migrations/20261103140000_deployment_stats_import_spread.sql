-- Deployment Statistics: weekly roster-import spread, quiet-day zeros (PR 1 of docs/brainstorms/2026-10-30-stats-import-days-design.md).
--
-- WHY. The weekly roster import (`_reseed_employees_run`, actor ...0005a5) files every leave / suspension / AWOL /
-- under-investigation change it finds dated the IMPORT DAY, so a fortnight of changes lands on one Wednesday, and its
-- returns to duty are never counted. The statistics rollup needs to know which movements the import filed, in which
-- import run, and which part of a day's number is a spread estimate. This migration is in two parts:
--
--   Part 1 (this block): the schema and the provenance. Inert on its own: nothing reads it until Part 2 and the app land.
--     1. deployment_stat_daily.estimated (D5/F8)       portion of `value` spread from a weekly import
--     2. roster_import_runs + begin/finish RPCs (F2)   explicit run records (with the outcome: a failed run is not a window
--                                                      boundary, R1-B1), written by the owner-run import tooling
--     3. roster_import_movements + trigger (D3/F2/F7)  insert-time provenance of the import's movements (and the date the
--                                                      import wrote, R1-B3), plus backfill
--     4. deployment_stat_import_state (D6)             "awaiting next import" marker, written by compute_deployment_stats
--   Part 2 (a later block of this same file, marked below): the events view, the single-day helper and
--     compute_deployment_stats(date).
--
-- DEPLOYMENT (D10). The new app code works on the old schema and the new one; the OLD code must never see the new data.
-- Order: owner says go -> merge -> production deploy Ready -> apply_migration via MCP (dry run first inside
-- begin ... rollback) -> verify the effect. Never `supabase db push` (prod's ledger holds apply stamps).
--
-- GRANT MODEL. roster_import_runs and roster_import_movements are service_role-only (no policies, no session grants):
-- written by SECURITY DEFINER functions and read by the rollup. deployment_stat_import_state is read by every signed-in session
-- through RLS (like deployment_stat_daily, whose numbers it annotates) and written by service_role only (the SECURITY DEFINER rollup).

-- ============================================================================================================
-- 1. deployment_stat_daily.estimated  (D5, F8)
-- ============================================================================================================
-- value = exact_count + estimated, where `estimated` is the part spread from a weekly import (units / 10000, exact at
-- 4 dp). Sheet and manual rows can be negative (corrections), so the upper bound is greatest(value, 0). Existing rows
-- all hold 0, so the constraint validates against every row already there. Drop-then-add keeps a re-run harmless.
ALTER TABLE public.deployment_stat_daily
  ADD COLUMN IF NOT EXISTS estimated numeric NOT NULL DEFAULT 0;

ALTER TABLE public.deployment_stat_daily
  DROP CONSTRAINT IF EXISTS deployment_stat_daily_estimated_check;
ALTER TABLE public.deployment_stat_daily
  ADD CONSTRAINT deployment_stat_daily_estimated_check
  CHECK (estimated >= 0 AND estimated <= greatest(value, 0));

COMMENT ON COLUMN public.deployment_stat_daily.estimated IS
  'Portion of `value` that was spread over the days since the previous weekly roster import (an estimate, shown as ≈ in the app); 0 for exact rows. Always 0 <= estimated <= greatest(value, 0). Written by compute_deployment_stats().';

-- ============================================================================================================
-- 2. roster_import_runs + begin/finish RPCs  (F2)
-- ============================================================================================================
-- The roster reseed runs as chunked RPC calls (one transaction each), so a run can straddle midnight and a
-- returns-only chunk can fall outside the span of its movements. Owner-run tooling therefore brackets the chunk loop
-- with begin_roster_import_run() / finish_roster_import_run(run_id); the run's own timestamps (not a calendar day,
-- not an effective_date) define which movements and returns belong to it.
CREATE TABLE IF NOT EXISTS public.roster_import_runs (
  run_id      bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_day     date        NOT NULL,
  started_at  timestamptz NOT NULL,
  finished_at timestamptz,
  ok          boolean     NOT NULL DEFAULT true,
  source      text        NOT NULL DEFAULT 'runner' CHECK (source IN ('runner', 'backfill')),
  CHECK (finished_at IS NULL OR finished_at >= started_at)
);

COMMENT ON TABLE public.roster_import_runs IS
  'One row per weekly roster import run. source runner = bracketed live by begin/finish_roster_import_run(); backfill = INFERRED by 20261103140000 from the created_at of past import movements (min - 60 min .. max + 60 min per Manila day). Service role only; read by the statistics rollup.';
COMMENT ON COLUMN public.roster_import_runs.run_id IS 'Identity key; roster_import_movements.run_id points here.';
COMMENT ON COLUMN public.roster_import_runs.run_day IS 'Manila (Asia/Manila) calendar date of started_at: the day the statistics rollup treats as the import day.';
COMMENT ON COLUMN public.roster_import_runs.started_at IS 'clock_timestamp() when begin_roster_import_run() ran (backfill: first movement created_at - 60 min).';
COMMENT ON COLUMN public.roster_import_runs.finished_at IS 'NULL while the run is open; set by finish_roster_import_run(), or by the next begin_roster_import_run() for a run left open more than 6 hours (closed as failed, R2-F3; backfill: last movement created_at + 60 min). A run with no finished_at is not a statistics window boundary yet (R2-F3).';
COMMENT ON COLUMN public.roster_import_runs.ok IS 'FALSE when the import tooling reported that the run raised (finish_roster_import_run(run_id, false)); the row stays for audit. A failed run is NOT a coverage-window boundary and does not make any day "covered": what it already filed (chunks commit one by one) and the returns inside its span are counted by the next successful run, spread over the whole gap since the last successful run (R1-B1). TRUE for every other run, including backfilled ones. A run still open (finished_at NULL, outcome unknown) is not a boundary either until it is finished ok (R2-F3); one left open for more than 6 hours is closed as failed (ok = false) by the next begin_roster_import_run().';
COMMENT ON COLUMN public.roster_import_runs.source IS 'runner = recorded live by the import tooling; backfill = inferred from historical movements.';

ALTER TABLE public.roster_import_runs ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: roster_import_runs — written only by the begin/finish SECURITY DEFINER RPCs and the 20261103140000 backfill; read only by the statistics rollup via service_role. No policy, no session grant on purpose.
REVOKE ALL ON public.roster_import_runs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.roster_import_runs TO service_role;

-- ============================================================================================================
-- 3. roster_import_movements  (D3, F2, F7)
-- ============================================================================================================
-- Which guard_movement_reports rows the roster import filed. Captured at INSERT time and never edited, so a later
-- change to the movement's notes or effective_date cannot move it in or out of the import set. run_day and created_at
-- come from the movement's created_at (Manila date), never from effective_date (F7).
CREATE TABLE IF NOT EXISTS public.roster_import_movements (
  movement_id uuid        PRIMARY KEY REFERENCES public.guard_movement_reports (id) ON DELETE CASCADE,
  run_id      bigint      REFERENCES public.roster_import_runs (run_id) ON DELETE SET NULL,
  run_day     date        NOT NULL,
  created_at  timestamptz NOT NULL,
  sheet_dated boolean     NOT NULL DEFAULT false,
  import_effective_date date NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_roster_import_movements_run_day ON public.roster_import_movements (run_day);
CREATE INDEX IF NOT EXISTS idx_roster_import_movements_run_id  ON public.roster_import_movements (run_id);

COMMENT ON TABLE public.roster_import_movements IS
  'Movements filed by the weekly roster import (actor ...0005a5, notes starting "Auto-filed by roster reseed"), recorded at insert time by trg_roster_import_movement_record and never edited. Existing rows were backfilled by 20261103140000 (historical inference from actor + notes prefix). Service role only; read by the statistics rollup.';
COMMENT ON COLUMN public.roster_import_movements.movement_id IS 'The guard_movement_reports row; deleting the movement deletes this row.';
COMMENT ON COLUMN public.roster_import_movements.run_id IS 'The roster_import_runs row whose [started_at, finished_at] contained the movement created_at; NULL when no run covered it (the runner never called begin) or the run row was deleted.';
COMMENT ON COLUMN public.roster_import_movements.run_day IS 'Import day: the linked run''s run_day, or the Manila date of created_at when no run is linked. Never derived from effective_date.';
COMMENT ON COLUMN public.roster_import_movements.created_at IS 'Copy of the movement''s created_at at insert time.';
COMMENT ON COLUMN public.roster_import_movements.import_effective_date IS 'The effective_date the import wrote on the movement at insert time (R1-B3). "Nobody has dated it since" means effective_date still equals this, NOT run_day: a chunk committed after Manila midnight files run_day + 1 while the run keeps the day it began on. Backfill: the Manila date of created_at (what the import wrote before 20261103140100 filed run-dated rows only). Insert-time snapshot, never edited.';
COMMENT ON COLUMN public.roster_import_movements.sheet_dated IS 'True when the import dated the movement itself: its notes ended "; effective date = sheet AWOL Date" at insert time (20261103140100). Such a movement is exact on its effective_date even when that date equals run_day, so it is never spread. Insert-time snapshot like the prefix rule: later note edits change nothing. The backfill leaves it false: movements filed before 20261103140100 never carry the suffix.';

ALTER TABLE public.roster_import_movements ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: roster_import_movements — written only by the SECURITY DEFINER insert trigger and the 20261103140000 backfill; read only by the statistics rollup via service_role. No policy, no session grant on purpose.
REVOKE ALL ON public.roster_import_movements FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.roster_import_movements TO service_role;

-- 3a. RPCs for the import tooling. SECURITY DEFINER because the tables carry no session grants; EXECUTE is for
-- service_role only (REVOKE names PUBLIC: a new function is born with PUBLIC EXECUTE, and anon reaches it through it).
CREATE OR REPLACE FUNCTION public.begin_roster_import_run()
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_started timestamptz := clock_timestamp();
  v_run_id  bigint;
BEGIN
  -- A run the tooling never finished (crash, killed script) would otherwise stay open forever and swallow later
  -- movements into its window. Close any open run older than 6 hours at the time of its last linked movement, AS FAILED
  -- (R2-F3): a run that was killed outright never reached finish_roster_import_run(run_id, false), and it never completed, so it
  -- must not become a window boundary. Like any failed run (R1-B1) its work is adopted by the next successful run.
  UPDATE public.roster_import_runs r
     SET finished_at = greatest(
           r.started_at,
           coalesce((SELECT max(m.created_at) FROM public.roster_import_movements m WHERE m.run_id = r.run_id),
                    r.started_at)),
         ok = false
   WHERE r.finished_at IS NULL
     AND r.started_at < v_started - interval '6 hours';

  INSERT INTO public.roster_import_runs (run_day, started_at, source)
  VALUES ((v_started AT TIME ZONE 'Asia/Manila')::date, v_started, 'runner')
  RETURNING run_id INTO v_run_id;

  RETURN v_run_id;
END;
$$;

COMMENT ON FUNCTION public.begin_roster_import_run() IS
  'Opens a roster import run (run_day = Manila date of now) and returns its run_id; first closes any open run older than 6 hours at its last linked movement AS FAILED (ok = false: it never completed, so it is not a statistics window boundary and the next successful run counts its work, R2-F3). Call before the reseed chunk loop, then finish_roster_import_run(run_id, ok). Service role only.';

REVOKE EXECUTE ON FUNCTION public.begin_roster_import_run() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.begin_roster_import_run() TO service_role;

-- R1-B1: p_ok = false records that the run raised. The signature gained a parameter, so the one-argument function of an earlier
-- revision of this file is dropped first: CREATE OR REPLACE with a new argument list would leave it behind as a second overload,
-- and PostgREST would then see two candidates for a call that names only p_run_id.
DROP FUNCTION IF EXISTS public.finish_roster_import_run(bigint);

CREATE OR REPLACE FUNCTION public.finish_roster_import_run(p_run_id bigint, p_ok boolean DEFAULT true)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Idempotent: an already finished run (including one closed as stale and failed by the next begin) keeps its finished_at. A failure is
  -- sticky: ok only ever goes from true to false, so a later plain finish(run_id) (the hint the tooling prints, a retried call)
  -- can never turn a failed run back into a window boundary. A NULL p_ok is the default (true).
  UPDATE public.roster_import_runs
     SET finished_at = coalesce(finished_at, greatest(started_at, clock_timestamp())),
         ok          = ok AND coalesce(p_ok, true)
   WHERE run_id = p_run_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'roster import run % does not exist', p_run_id USING ERRCODE = 'no_data_found';
  END IF;
END;
$$;

COMMENT ON FUNCTION public.finish_roster_import_run(bigint, boolean) IS
  'Closes a roster import run (finished_at = now) when still open and records its outcome: p_ok = false marks the run failed (ok = false, sticky; the import tooling passes it when the run raised). A failed run is not a statistics window boundary and covers no day (R1-B1). A no-op for finished_at when already finished; raises no_data_found when the run does not exist. Service role only.';

REVOKE EXECUTE ON FUNCTION public.finish_roster_import_run(bigint, boolean) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.finish_roster_import_run(bigint, boolean) TO service_role;

-- 3b. Insert-time recorder. SECURITY DEFINER (house pattern, see guard_uirs_set_client_id): the target table has RLS
-- and no write policy, so an invoker trigger would silently write 0 rows for a signed-in session. Pinned search_path.
-- The WHEN clause keeps the function off every non-import movement. The notes check is an INSERT-TIME snapshot: later
-- edits of notes or effective_date change nothing here.
CREATE OR REPLACE FUNCTION public.roster_import_movement_record()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_run_id      bigint;
  v_run_day     date;
  v_sheet_dated boolean;
BEGIN
  IF NEW.notes IS NULL OR NEW.notes NOT LIKE 'Auto-filed by roster reseed%' THEN
    RETURN NULL;
  END IF;

  -- The import dated this movement itself (the sheet's AWOL Date, 20261103140100): exact on its date even when that date
  -- happens to be the run day. Snapshot at INSERT time, like the prefix rule above.
  v_sheet_dated := NEW.notes LIKE '%; effective date = sheet AWOL Date';

  -- The run whose window contains the movement's created_at (latest start wins if windows overlap). An unfinished run
  -- counts for 6 hours, matching begin_roster_import_run()'s stale rule.
  SELECT r.run_id, r.run_day
    INTO v_run_id, v_run_day
    FROM public.roster_import_runs r
   WHERE NEW.created_at >= r.started_at
     AND NEW.created_at <= coalesce(r.finished_at, r.started_at + interval '6 hours')
   ORDER BY r.started_at DESC, r.run_id DESC
   LIMIT 1;

  -- No run covers it (a runner that forgot to call begin): still counted, on the Manila date it was created.
  IF v_run_id IS NULL THEN
    v_run_day := (NEW.created_at AT TIME ZONE 'Asia/Manila')::date;
  END IF;

  -- import_effective_date = the date the import wrote (R1-B3). It can differ from run_day: the import takes its date per chunk
  -- transaction, so a chunk committed after Manila midnight files run_day + 1 while the run keeps the day it began on.
  INSERT INTO public.roster_import_movements (movement_id, run_id, run_day, created_at, sheet_dated, import_effective_date)
  VALUES (NEW.id, v_run_id, v_run_day, NEW.created_at, v_sheet_dated, NEW.effective_date)
  ON CONFLICT (movement_id) DO NOTHING;

  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.roster_import_movement_record() IS
  'AFTER INSERT trigger function on guard_movement_reports (actor ...0005a5 only): records the movement in roster_import_movements when notes start with "Auto-filed by roster reseed", linked to the covering roster_import_runs row. Insert-time snapshot; trigger-only.';

REVOKE EXECUTE ON FUNCTION public.roster_import_movement_record() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.roster_import_movement_record() TO service_role;

DROP TRIGGER IF EXISTS trg_roster_import_movement_record ON public.guard_movement_reports;
CREATE TRIGGER trg_roster_import_movement_record
  AFTER INSERT ON public.guard_movement_reports
  FOR EACH ROW
  WHEN (NEW.submitted_by = '00000000-0000-0000-0000-0000000005a5'::uuid)
  EXECUTE FUNCTION public.roster_import_movement_record();

-- 3c. Backfill (HISTORICAL INFERENCE, not a record). The import never wrote run records before today, so past runs
-- are reconstructed from the movements themselves: rows by the system actor whose notes start with the import prefix,
-- grouped by the Manila date of created_at. One 'backfill' run per day spans min(created_at) - 60 min .. max(created_at)
-- + 60 min, and the day's movements are linked to it. A run that straddled Manila midnight shows up as two inferred
-- runs. Idempotent (a day that already has a backfill run, and a movement that is already recorded, are skipped) and a
-- no-op on an empty database, which is what the CI replay-from-zero sees. Backfilled runs count as successful (ok defaults to
-- true). import_effective_date is the Manila date of created_at, NOT the movement's current effective_date: before
-- 20261103140100 the import wrote exactly that date, so a movement a person has re-dated since stays exact (R1-B3).
-- >>> backfill (copied verbatim into supabase/tests/deployment_stats_import_spread.test.sql; scripts/__tests__/roster-import-backfill-copy.test.ts keeps the two equal)
INSERT INTO public.roster_import_runs (run_day, started_at, finished_at, source)
SELECT g.d, g.first_at - interval '60 minutes', g.last_at + interval '60 minutes', 'backfill'
  FROM (
    SELECT (m.created_at AT TIME ZONE 'Asia/Manila')::date AS d,
           min(m.created_at) AS first_at,
           max(m.created_at) AS last_at
      FROM public.guard_movement_reports m
     WHERE m.submitted_by = '00000000-0000-0000-0000-0000000005a5'::uuid
       AND m.notes LIKE 'Auto-filed by roster reseed%'
     GROUP BY 1
  ) g
 WHERE NOT EXISTS (
         SELECT 1 FROM public.roster_import_runs r
          WHERE r.source = 'backfill' AND r.run_day = g.d)
 ORDER BY g.d;

INSERT INTO public.roster_import_movements (movement_id, run_id, run_day, created_at, import_effective_date)
SELECT m.id,
       (SELECT r.run_id FROM public.roster_import_runs r
         WHERE r.source = 'backfill' AND r.run_day = (m.created_at AT TIME ZONE 'Asia/Manila')::date
         ORDER BY r.run_id DESC LIMIT 1),
       (m.created_at AT TIME ZONE 'Asia/Manila')::date,
       m.created_at,
       (m.created_at AT TIME ZONE 'Asia/Manila')::date
  FROM public.guard_movement_reports m
 WHERE m.submitted_by = '00000000-0000-0000-0000-0000000005a5'::uuid
   AND m.notes LIKE 'Auto-filed by roster reseed%'
ON CONFLICT (movement_id) DO NOTHING;
-- <<< backfill

-- ============================================================================================================
-- 4. deployment_stat_import_state  (D6)
-- ============================================================================================================
-- One row per day >= the zero floor, rewritten by the same compute_deployment_stats(day) call that writes the day's
-- values, so the marker and the numbers commit together: an import not yet rolled up, a half-finished rollup or a
-- failed cron all keep showing "awaiting".
CREATE TABLE IF NOT EXISTS public.deployment_stat_import_state (
  day           date        PRIMARY KEY,
  awaiting      boolean     NOT NULL,
  run_day       date,
  window_start  date,
  batch_events  integer,
  batch_returns integer,
  computed_at   timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.deployment_stat_import_state IS
  'Per-day weekly-import coverage marker for the statistics pages (awaiting = no import run covered the day when it was computed). Written by compute_deployment_stats() with the day''s values; read by the Deployment Statistics page. Service role writes only.';
COMMENT ON COLUMN public.deployment_stat_import_state.day IS 'The statistics day.';
COMMENT ON COLUMN public.deployment_stat_import_state.awaiting IS 'True when no weekly import run covered the day at compute time ("awaiting next import").';
COMMENT ON COLUMN public.deployment_stat_import_state.run_day IS 'Import day of the run that covers this day; NULL while awaiting.';
COMMENT ON COLUMN public.deployment_stat_import_state.window_start IS 'First day of the covering run''s spread window (the day itself falls in window_start .. run_day); NULL while awaiting.';
COMMENT ON COLUMN public.deployment_stat_import_state.batch_events IS 'Status-change movements the covering run filed (its spread batch size); NULL while awaiting.';
COMMENT ON COLUMN public.deployment_stat_import_state.batch_returns IS 'Returns to duty the covering run recorded (its spread batch size); NULL while awaiting.';
COMMENT ON COLUMN public.deployment_stat_import_state.computed_at IS 'When compute_deployment_stats() last wrote this row.';

ALTER TABLE public.deployment_stat_import_state ENABLE ROW LEVEL SECURITY;

-- Read audience: exactly deployment_stat_daily_read (any signed-in account; the statistics section itself is opened by
-- section grants, not only by the admin tier). Anyone who can read the numbers must also see which days are still
-- "awaiting the next import", or the page would show an estimate without its caveat. The marker holds no personal data:
-- a date, a boolean and three counts. Writes: service role / SECURITY DEFINER functions only (no write policy).
DROP POLICY IF EXISTS deployment_stat_import_state_read ON public.deployment_stat_import_state;
CREATE POLICY deployment_stat_import_state_read
  ON public.deployment_stat_import_state FOR SELECT
  TO authenticated
  USING (true);

REVOKE ALL ON public.deployment_stat_import_state FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.deployment_stat_import_state TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.deployment_stat_import_state TO service_role;

-- ===== Part 2: spread expansion, events view, compute (T1b) =====

-- Part 2 is the part that changes what the statistics page shows. It is applied after the app code that reads `estimated`
-- and the import state is live (D10), because the OLD code would render the fractional values as raw numbers.
--
--   5. _deployment_stat_zero_floor()            the one place the zero-fill start day (2026-08-13) lives
--   6. _deployment_stat_import_windows()        run days, their spans and spread windows (D4, F2, F3)
--   7. _deployment_stat_event_rows(from, to)    THE expansion: exact movements, sheet exits, spread import movements and
--                                               spread import returns, each with units (D5)
--   8. v_deployment_stat_events                 the full expansion (inspection / tests); the live 11 columns, then 3 appended
--   9. deployment_stat_events_for_day(day)      the same expansion for ONE day (what compute_deployment_stats reads)
--  10. compute_deployment_stats(date)           live body + zero-fill from the floor + estimated + the import-state row
--  11. cron-health baseline reset, recompute floor -> yesterday (a top-level DO below, marked replay-ok)

-- ============================================================================================================
-- 5. The zero floor
-- ============================================================================================================
-- Before 2026-08-13 the app was not recording movements (the 27 Jul - 12 Aug gap), so a quiet day there is "no data",
-- not a real zero. From the floor on every finished day writes its movement metrics, zeros included (D1). The windows,
-- the expansion and compute_deployment_stats() all read this one function, so they cannot disagree about where it is.
CREATE OR REPLACE FUNCTION public._deployment_stat_zero_floor()
RETURNS date
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = public
AS $$
  SELECT DATE '2026-08-13'
$$;

COMMENT ON FUNCTION public._deployment_stat_zero_floor() IS
  'First statistics day (2026-08-13) from which a day with no events writes zeros instead of nothing, and before which no import spread window reaches. Single source for _deployment_stat_import_windows(), _deployment_stat_event_rows() and compute_deployment_stats(). Service role only.';

REVOKE ALL ON FUNCTION public._deployment_stat_zero_floor() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._deployment_stat_zero_floor() TO service_role;

-- ============================================================================================================
-- 6. Run days and windows  (D4 as amended by F2 / F3)
-- ============================================================================================================
-- RUN DAYS = the run_day of every SUCCESSFUL roster_import_runs row (ok AND finished: "successful" below), plus every run_day of an
-- import movement that is not linked to a failed or unfinished run. Several runs on one day are one run day (their spans are all kept).
-- A run that is not successful is not a boundary. Two kinds: a FAILED run (ok = false, R1-B1; this includes a run killed outright,
-- which the next begin_roster_import_run() closes as failed, R2-F3) and an UNFINISHED run (finished_at IS NULL, R2-F3: its outcome is
-- not known yet, so it only becomes a boundary when finish_roster_import_run(run_id) marks it done; until then it counts like a
-- failed one). A non-successful run covers no day: its chunks commit one by one, so what it already filed and
-- the returns inside its span are real, but they belong to the first successful run on or after its day (the retry), whose window
-- therefore stretches back over the whole gap since the last SUCCESSFUL run. While no such run exists yet they count for nothing
-- and the days stay awaiting. _deployment_stat_event_rows() applies the same rule to such a run's movements ("adopting run day"):
-- keep the two in step ("successful" = r.ok AND r.finished_at IS NOT NULL in both).
-- SPAN = where the run's own records say it was working: a recorded run is
-- [started_at, coalesce(finished_at, started_at + 6 h)]; the movements of a day with NO run record (run_id NULL) get the
-- implicit span min(created_at) - 60 min .. max(created_at) + 60 min, exactly like the backfill.
-- WINDOW of a run day R = greatest(previous run day + 1, floor) .. R; the first run day ever = greatest(R - 6, floor). A long
-- gap between runs is spread over the whole gap (F3, no cap); a window never reaches before the floor, and a run day before
-- the floor therefore has an EMPTY window (window_start > run_day) and its movements stay exact.
-- One output row per (run day, span); a run day that has no span still appears once with NULL span columns.
CREATE OR REPLACE FUNCTION public._deployment_stat_import_windows()
RETURNS TABLE (run_day date, window_start date, span_start timestamptz, span_end timestamptz)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH spans AS (
    -- a recorded run counts for its own day when it succeeded (ok and finished), for the retry's day when it failed or has not
    -- finished (R2-F3) (NULL = no retry yet: dropped)
    SELECT x.run_day, x.span_start, x.span_end
      FROM (SELECT CASE WHEN r.ok AND r.finished_at IS NOT NULL THEN r.run_day
                        ELSE (SELECT min(o.run_day) FROM public.roster_import_runs o
                               WHERE o.ok AND o.finished_at IS NOT NULL AND o.run_day >= r.run_day)
                   END AS run_day,
                   r.started_at AS span_start,
                   coalesce(r.finished_at, r.started_at + interval '6 hours') AS span_end
              FROM public.roster_import_runs r) x
     WHERE x.run_day IS NOT NULL
    UNION ALL
    SELECT m.run_day,
           min(m.created_at) - interval '60 minutes',
           max(m.created_at) + interval '60 minutes'
      FROM public.roster_import_movements m
     WHERE m.run_id IS NULL
     GROUP BY m.run_day
  ), days AS (
    SELECT s.run_day FROM spans s
    UNION
    SELECT m.run_day FROM public.roster_import_movements m
     WHERE NOT EXISTS (SELECT 1 FROM public.roster_import_runs r
                        WHERE r.run_id = m.run_id AND NOT (r.ok AND r.finished_at IS NOT NULL))
  ), win AS (
    SELECT d.run_day,
           CASE WHEN lag(d.run_day) OVER (ORDER BY d.run_day) IS NULL
                THEN greatest(d.run_day - 6, public._deployment_stat_zero_floor())
                ELSE greatest(lag(d.run_day) OVER (ORDER BY d.run_day) + 1, public._deployment_stat_zero_floor())
           END AS window_start
      FROM days d
  )
  SELECT w.run_day, w.window_start, s.span_start, s.span_end
    FROM win w
    LEFT JOIN spans s ON s.run_day = w.run_day
$$;

COMMENT ON FUNCTION public._deployment_stat_import_windows() IS
  'Weekly roster import run days with their spread window and time spans (one row per run day and span). Run days = the run_day of every successful roster_import_runs row (ok and finished) + the run_day of every import movement not linked to a failed or unfinished run; a FAILED run (including one closed as stale by begin_roster_import_run()) and an UNFINISHED run (finished_at NULL) are not run days (their span counts for the first successful run on or after them, none yet = dropped; R2-F3); a recorded run spans [started_at, finished_at or started_at + 6 h], movements with no run record span min..max created_at +/- 60 min per run day. Window = greatest(previous run day + 1, floor) .. run day (first run: run day - 6), never before _deployment_stat_zero_floor(); no cap. Service role only.';

REVOKE ALL ON FUNCTION public._deployment_stat_import_windows() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._deployment_stat_import_windows() TO service_role;

-- ============================================================================================================
-- 7. The expansion  (arms A-D, D3 / D4 / D5 / F6)
-- ============================================================================================================
-- ONE definition of "what happened on which day", read by the full-history view AND by the single-day helper that the
-- rollup uses, so the two cannot drift. p_from / p_to (NULL = unbounded) keep a one-day call cheap: only the run windows
-- that overlap the range are expanded.
--
--   A  app-filed movements, on their own date (awol_unverified: expected_return + 1; for an IMPORT-filed awol_unverified the
--      fallback is effective_date, never reviewed_at, which for an import row is merely the run time). Includes import
--      movements whose date is no longer the date the import wrote (the import dated it itself, e.g. the sheet's AWOL Date,
--      or a person edited it), a sheet-dated one even when its AWOL Date IS the run day (roster_import_movements.sheet_dated),
--      a movement of a run before the floor, and an awol_unverified that has a return date.
--   B  sheet-dated exits with no movement behind them (unchanged).
--   C  import movements still dated by the import (effective_date = roster_import_movements.import_effective_date, the date the
--      import wrote, which is NOT always the run day: a chunk committed after Manila midnight files run day + 1 (R1-B3); run day
--      on or after the floor, not sheet_dated; an awol_unverified also needs expected_return IS NULL): ESTIMATED, spread over
--      the run's window. A movement of a FAILED run (R1-B1) takes the window of the first successful run on or after it (the
--      retry); until one exists it is pending and is in no arm (it counts for nothing yet).
--   D  import returns to duty: status-audit rows with no actor, from one of the 13 out-statuses to on_duty / borrowed, recorded
--      inside a run's span, with no APPLIED movement reviewed within +/- 2 minutes that accounts for the transition (its
--      prior_status is the status the audit row left and it moves the guard to the status the audit row entered):
--      ESTIMATED, spread over the run's window.
--        * A return the guard ALREADY HAS as an exact movement-in is dropped: an arm-A movement for the same guard that
--          moves them onto duty from the very status the audit row left, dated within 14 days of the window AND within the
--          same leave cycle, i.e. with no out-movement of the guard (exact or filed by an import) between it and the audit's
--          return, on either side (an exact return in October, a sick leave in the middle of the month and an import return on the
--          21st are two cycles: the 21st is a return of its own, R1-B4, R2-F1; an exact leave on the 24th and its return on the
--          28th are a later cycle than an import return on the 22nd, R2-B2; so is a leave that starts on the 22nd AFTER the
--          09:00 import return, whose own exact return comes on the 28th, R3-B1, R4-B1, R4-F1, R4 recheck: the order of an out-movement
--          against the return is the order of the MOMENTS it was applied - the movement's own guard_movement_audit entry against the
--          audit row of the return - not of the dates, of reviewed_at (which the app re-stamps on a flag/acknowledge move) or of the
--          guard's status history (which is not tied to one movement); and the exact movement-in has a moment too, R5-B1: a leave
--          applied between an exact return at 08:00 and the import's return of the same day - or the next - is a cycle boundary
--          even when it is dated the exact return's day. A movement with no known moment falls back to its date).
--          (That is the 1b rule of compute_deployment_stats, so nothing is counted twice.) Note the stale-leave sweep close_stale_leave_returns files its closing assignment order with
--          prior_status = on_duty (it only closes guards whose status is already on_duty) right after the last chunk, so within
--          2 minutes of the import's own audit row. 1b does NOT count it as a movement-in, so it must not hide the return from the
--          two-minute rule either: it does not account for the transition (prior_status on_duty, not the leave status), the
--          sweep's guards keep their return here and are counted exactly once (R1-B2).
--        * A return whose guard has an exact out-movement inside the window is spread only over the days AFTER that
--          movement's day (never before its own leave); if that leaves no day it lands on the run day.
-- D5: an estimated event is 10000 units over its n window days, floor(10000 / n) each and the remainder one unit more on
-- the first days, so a window always sums to exactly 10000 (= 1.0000). Exact rows carry 10000 units.
CREATE OR REPLACE FUNCTION public._deployment_stat_event_rows(p_from date, p_to date)
RETURNS TABLE (
  event_source    text,
  movement_id     uuid,
  guard_id        uuid,
  movement_type   text,
  stat_day        date,
  prior_status    text,
  target_status   text,
  desirable       boolean,
  may_reapply     boolean,
  effective_date  date,
  expected_return date,
  units           integer,
  estimated       boolean,
  import_run_day  date,
  event_key       text
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH rng AS (
    SELECT coalesce(p_from, '-infinity'::date) AS f,
           coalesce(p_to,   'infinity'::date)  AS t
  ), outs AS (
    -- the 13 statuses the roster import files a movement for (v_out_statuses of _reseed_employees_run)
    SELECT ARRAY['on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_educational_leave',
                 'on_paternity_leave', 'on_maternity_leave', 'on_201_completion_leave', 'on_training_leave',
                 'suspended', 'under_investigation', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent']::text[] AS s
  ), gm AS NOT MATERIALIZED (
    -- Applied movements. 'flagged' applies like acknowledged (isApplyingTransition, lib/movements/status-transitions.ts);
    -- back_to_duty / approved_back_to_duty never flip a status; cancelled and withdrawn revert it. applied_to_status is NOT
    -- used: 31 cancelled rows still carry it as true.
    SELECT m.id, m.guard_id, m.movement_type, m.prior_status, m.desirable, m.may_reapply,
           m.effective_date, m.expected_return, m.reviewed_at, m.created_at,
           (i.movement_id IS NOT NULL) AS is_import,
           -- The MOMENT the movement was applied (R4 recheck, R5-B1), read by the return dedup of arm D for BOTH ends of a leave cycle (the
           -- out-movement y and the exact movement-in x), so the two cannot drift. Not read by anything else: this column is only evaluated
           -- where the dedup refers to it. NULL = no known moment (see arm D).
           coalesce(
             (SELECT max(ga.changed_at)
                FROM public.guard_movement_audit ga
               WHERE ga.movement_id = m.id
                 AND ga.op IN ('insert', 'update')
                 AND ga.new_row ->> 'review_status' IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
                 AND (ga.op = 'insert'
                      OR coalesce(ga.old_row ->> 'review_status', '') NOT IN ('acknowledged', 'deployed', 'borrowed', 'flagged'))),
             CASE WHEN i.movement_id IS NOT NULL THEN m.created_at END) AS moved_at,
           -- The run day the movement counts for: its run's day, or - when that run FAILED (R1-B1) or has not FINISHED (R2-F3) -
           -- the first successful (ok and finished) run day on or after it (the retry; NULL while there is none, the movement is
           -- then pending). Same rule as the spans of _deployment_stat_import_windows().
           CASE WHEN ir.run_id IS NOT NULL AND NOT (ir.ok AND ir.finished_at IS NOT NULL)
                THEN (SELECT min(o.run_day) FROM public.roster_import_runs o
                       WHERE o.ok AND o.finished_at IS NOT NULL AND o.run_day >= ir.run_day)
                ELSE i.run_day
           END AS import_run_day,
           -- D3 date confidence: still dated by the import = nobody and nothing has dated it since. The comparison is with the
           -- date the import WROTE (import_effective_date), not with the run day: a chunk committed after Manila midnight files
           -- run day + 1 (R1-B3). The import did not date it itself either: a sheet-dated movement whose AWOL Date equals the
           -- run day is exact, not spread.
           coalesce(i.run_day >= public._deployment_stat_zero_floor()
                    AND m.effective_date = i.import_effective_date
                    AND NOT i.sheet_dated
                    AND (m.movement_type <> 'awol_unverified' OR m.expected_return IS NULL), false) AS is_import_dated
      FROM public.guard_movement_reports m
      LEFT JOIN public.roster_import_movements i ON i.movement_id = m.id
      LEFT JOIN public.roster_import_runs ir ON ir.run_id = i.run_id
     WHERE m.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
  ), a AS NOT MATERIALIZED (
    -- (A) exact movements. employees.status the movement moves the guard TO is the SQL mirror of statusForMovement() in
    -- lib/movements/status-transitions.ts. Change both.
    SELECT 'movement'::text AS event_source,
           g.id             AS movement_id,
           g.guard_id,
           g.movement_type,
           CASE
             WHEN g.movement_type = 'awol_unverified' AND g.is_import
               THEN coalesce(g.expected_return + 1, g.effective_date)
             WHEN g.movement_type = 'awol_unverified'
               THEN coalesce(g.expected_return + 1,
                             (g.reviewed_at AT TIME ZONE 'Asia/Manila')::date,
                             g.effective_date)
             ELSE g.effective_date
           END              AS stat_day,
           g.prior_status,
           CASE g.movement_type
             WHEN 'request_back_to_duty' THEN NULL
             WHEN 'assignment_order'     THEN 'on_duty'
             WHEN 'on_duty_borrowed'     THEN 'borrowed'
             ELSE g.movement_type
           END              AS target_status,
           g.desirable,
           g.may_reapply,
           g.effective_date,
           g.expected_return,
           g.moved_at
      FROM gm g
     WHERE NOT g.is_import_dated
  ), win AS MATERIALIZED (
    SELECT * FROM public._deployment_stat_import_windows()
  ), sel AS (
    -- the run windows that overlap the requested range (windows are disjoint, so a one-day call picks exactly one)
    SELECT DISTINCT w.run_day, w.window_start
      FROM win w, rng
     WHERE w.window_start <= w.run_day
       AND w.window_start <= rng.t
       AND w.run_day >= rng.f
  ), c_ev AS (
    -- (C) estimated import movements of the selected runs
    SELECT g.id, g.guard_id, g.movement_type, g.prior_status, g.desirable, g.may_reapply,
           g.effective_date, g.expected_return, g.import_run_day, s.window_start,
           (g.import_run_day - s.window_start + 1) AS n_days
      FROM gm g
      JOIN sel s ON s.run_day = g.import_run_day
     WHERE g.is_import_dated
  ), c AS (
    SELECT 'import'::text AS event_source,
           e.id           AS movement_id,
           e.guard_id,
           e.movement_type,
           (e.window_start + k.i)::date AS stat_day,
           e.prior_status,
           e.movement_type AS target_status,
           e.desirable,
           e.may_reapply,
           e.effective_date,
           e.expected_return,
           (10000 / e.n_days) + CASE WHEN k.i < 10000 % e.n_days THEN 1 ELSE 0 END AS units,
           true           AS estimated,
           e.import_run_day,
           'm:' || e.id::text AS event_key
      FROM c_ev e
     CROSS JOIN LATERAL generate_series(0, e.n_days - 1) AS k(i)
      CROSS JOIN rng
     WHERE (e.window_start + k.i) BETWEEN rng.f AND rng.t
  ), r_raw AS (
    -- (D) candidate returns: no-actor audit rows from an out-status back on duty, inside the span of a selected run. A row
    -- inside the spans of two run days belongs to the LATER run day (checked against every run day, not only the selected
    -- ones, so the answer does not depend on the range asked for).
    SELECT DISTINCT ON (au.id)
           au.id AS audit_id, au.employee_id AS guard_id, au.old_status, au.new_status, au.changed_at,
           (au.changed_at AT TIME ZONE 'Asia/Manila')::date AS audit_day, w.run_day, w.window_start
      FROM public.employees_status_audit au
      JOIN win w ON au.changed_at BETWEEN w.span_start AND w.span_end
      JOIN sel s ON s.run_day = w.run_day
      CROSS JOIN outs o
     WHERE au.changed_by IS NULL
       AND au.old_status = ANY (o.s)
       AND au.new_status IN ('on_duty', 'borrowed')
       AND NOT EXISTS (SELECT 1 FROM win w2
                        WHERE w2.run_day > w.run_day
                          AND au.changed_at BETWEEN w2.span_start AND w2.span_end)
       -- A movement behind the flip must ACCOUNT for it (R1-B2): applied, filed from the status the audit row left, onto the status
       -- it entered (the SQL mirror of statusForMovement(), as in arm A). One that merely sits within two minutes does not: the
       -- stale-leave sweep files its closing assignment order (prior_status on_duty) right after the last chunk, and it must not
       -- make the import's own return disappear.
       AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports mv
                        WHERE mv.guard_id = au.employee_id
                          AND mv.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
                          AND mv.prior_status = au.old_status
                          AND CASE mv.movement_type
                                WHEN 'assignment_order' THEN 'on_duty'
                                WHEN 'on_duty_borrowed' THEN 'borrowed'
                                ELSE mv.movement_type
                              END = au.new_status
                          AND mv.reviewed_at BETWEEN au.changed_at - interval '2 minutes'
                                                 AND au.changed_at + interval '2 minutes')
     ORDER BY au.id, w.run_day DESC
  ), r AS (
    SELECT q.audit_id, q.guard_id, q.old_status, q.new_status, q.run_day, q.window_start,
           -- never before the guard's own (exact) leave inside the window
           least(
             greatest(q.window_start,
                      coalesce((SELECT max(x.stat_day) + 1
                                  FROM a x, outs o
                                 WHERE x.guard_id = q.guard_id
                                   AND x.movement_type = ANY (o.s)
                                   AND x.stat_day BETWEEN q.window_start AND q.run_day),
                               q.window_start)),
             q.run_day) AS from_day
      FROM r_raw q
     WHERE NOT EXISTS (SELECT 1 FROM a x
                        WHERE x.guard_id = q.guard_id
                          AND x.target_status IN ('on_duty', 'borrowed')
                          AND x.prior_status = q.old_status
                          AND x.stat_day BETWEEN q.window_start - 14 AND q.run_day + 14
                          -- the same leave cycle (R1-B4, R2-B2, R2-F1, R3-B1, R4-B1, R4-F1, R4 recheck, R5-B1): no out-movement of the guard lies
                          -- between the exact movement-in and the audit's return, on either side. An earlier exact return belongs to an earlier
                          -- leave, a later one to a later leave. The boundary is EVERY applied out-movement (gm), the ones the import filed too
                          -- (arm A holds only exact movements). Where the data knows it, the order is the order of MOMENTS, on all three ends:
                          --   * the audit's return is a MOMENT: q.changed_at.
                          --   * an out-movement (y) lies before or after a return by the moment IT was applied (y.moved_at), NOT by its
                          --     effective_date (a leave can be back-dated, R4-F1), NOT by reviewed_at (the app re-stamps it on every
                          --     acknowledged <-> flagged move without changing the status, R4-B1) and NOT by the guard's employees_status_audit
                          --     (R4 recheck: a flip into the leave status is not tied to a movement, so two open leaves of one guard both matched
                          --     the first flip, and an acknowledge that was undone and made again kept its obsolete first flip). moved_at (gm) is
                          --     read from the MOVEMENT's own history, public.guard_movement_audit (movement_id = the movement's id), which
                          --     trg_guard_movement_audit writes inside the same transaction as every INSERT and every UPDATE of
                          --     guard_movement_reports (every code path, the app's gm_commit_transition and the import included; a fire-and-forget
                          --     app log such as audit_log is neither complete nor atomic). It is the LATEST entry that left the movement in an
                          --     applied state (acknowledged / flagged / deployed / borrowed, the states gm keeps) from a state that is not
                          --     applied, or that filed it already applied (an INSERT: an admin-filed movement, an import movement):
                          --       * a re-flag (acknowledged <-> flagged) is applied -> applied: it is not an application, the moment stays;
                          --       * an undo (applied -> pending) followed by a new acknowledge: the new entry is the latest, so it wins;
                          --       * needs_review -> acknowledged (a duplicate accepted) is an application.
                          --     (An application is the status change itself: gm_commit_transition flips employees.status in the same
                          --     transaction, so the entry carries the very instant of the flip. An admin-filed movement is inserted applied and
                          --     the status flip follows within the request, milliseconds later.)
                          --     Second tier, an IMPORT-filed movement (public.roster_import_movements has a row for it) with no such entry: it is
                          --     filed already applied, so its moment is its created_at. No entry and not import-filed (a movement older than the
                          --     trigger whose snapshot predates its review, or entries removed) = NO KNOWN moment (moved_at NULL). The entries
                          --     are the movement's, so no other movement of the guard can lend one.
                          --   * the exact movement-in (x) is a MOMENT too since R5-B1: x.moved_at, the very same gm column, so the two ends cannot
                          --     drift. It used to be a DATE, so a leave applied BETWEEN an exact return and the audit's return was no boundary when
                          --     the dates tied or crossed: an exact return acknowledged at 08:00, a new sick leave dated that day applied at 10:00
                          --     and the import returning the guard that day (or the next) are two returns, and counted as one.
                          -- Both moments known (x.moved_at and y.moved_at): y separates x from q when it was applied between them, in whichever
                          -- order the two returns fall: before one of them and not before the other, (y.moved_at <= x.moved_at) <> (y.moved_at
                          -- <= q.changed_at). A tie puts y BEFORE the return it ties with (what a same-day date always did).
                          -- Either moment unknown: the DATES decide, exactly as before R5-B1 - never a separation invented from a missing moment.
                          -- The exact return is then a DATE (x.stat_day), and an out-movement dated its day lies BEFORE it; the audit's return
                          -- stays a moment when y's is known and a date when it is not:
                          --   Forward (the exact return is on or after the audit's day): the out-movement separates when it was applied after
                          --   the return (moved_at > q.changed_at) and is not dated after the exact return day; unknown moment: dated after
                          --   the audit's day and not after the exact return day.
                          --   Mirror (the exact return is before the audit's day): it separates when it is dated after the exact return day and
                          --   was applied at or before the return (moved_at <= q.changed_at); unknown moment: dated after the exact return day
                          --   and not after the audit's day.
                          AND NOT EXISTS (SELECT 1
                                            FROM gm y
                                           CROSS JOIN outs o
                                           WHERE y.guard_id = q.guard_id
                                             AND y.movement_type = ANY (o.s)
                                             AND CASE
                                                   -- both moments known: y was applied between the two returns
                                                   WHEN x.moved_at IS NOT NULL AND y.moved_at IS NOT NULL
                                                     THEN (y.moved_at <= x.moved_at) <> (y.moved_at <= q.changed_at)
                                                   -- the exact movement-in is the earlier end (by its date)
                                                   WHEN x.stat_day < q.audit_day
                                                     THEN y.effective_date > x.stat_day
                                                          AND CASE WHEN y.moved_at IS NOT NULL
                                                                   THEN y.moved_at <= q.changed_at
                                                                   ELSE y.effective_date <= q.audit_day
                                                              END
                                                   -- the exact movement-in is the later end (or on the audit's day)
                                                   ELSE y.effective_date <= x.stat_day
                                                        AND CASE WHEN y.moved_at IS NOT NULL
                                                                 THEN y.moved_at > q.changed_at
                                                                 ELSE y.effective_date > q.audit_day
                                                            END
                                                 END))
  ), d AS (
    SELECT 'import'::text AS event_source,
           NULL::uuid     AS movement_id,
           q.guard_id,
           CASE q.new_status WHEN 'borrowed' THEN 'on_duty_borrowed' ELSE 'assignment_order' END AS movement_type,
           (q.from_day + k.i)::date AS stat_day,
           q.old_status   AS prior_status,
           q.new_status   AS target_status,
           NULL::boolean  AS desirable,
           NULL::boolean  AS may_reapply,
           q.run_day      AS effective_date,
           NULL::date     AS expected_return,
           (10000 / (q.run_day - q.from_day + 1))
             + CASE WHEN k.i < 10000 % (q.run_day - q.from_day + 1) THEN 1 ELSE 0 END AS units,
           true           AS estimated,
           q.run_day      AS import_run_day,
           'r:' || q.audit_id::text AS event_key
      FROM r q
     CROSS JOIN LATERAL generate_series(0, q.run_day - q.from_day) AS k(i)
      CROSS JOIN rng
     WHERE (q.from_day + k.i) BETWEEN rng.f AND rng.t
  )
  SELECT x.event_source, x.movement_id, x.guard_id, x.movement_type, x.stat_day, x.prior_status, x.target_status,
         x.desirable, x.may_reapply, x.effective_date, x.expected_return, x.units, x.estimated, x.import_run_day, x.event_key
  FROM (
    SELECT a.event_source, a.movement_id, a.guard_id, a.movement_type, a.stat_day, a.prior_status, a.target_status,
           a.desirable, a.may_reapply, a.effective_date, a.expected_return,
           10000 AS units, false AS estimated, NULL::date AS import_run_day, 'm:' || a.movement_id::text AS event_key
      FROM a, rng
     WHERE a.stat_day BETWEEN rng.f AND rng.t

    UNION ALL

    -- (B) sheet-dated exits with no movement behind them. exit_movement_id is NOT a reliable link (set on 35 of 39
    -- resignation movements' episodes, and on 12 xls_import episodes that also have a movement), so the de-duplication is
    -- by fact: an applied movement of the same type for the same guard whose effective_date falls inside the episode (a
    -- resignation filed in advance can post-date the close by a few days, hence + 30).
    SELECT 'sheet_exit'::text, NULL::uuid, e.employee_id, e.exit_reason, e.end_date,
           NULL::text, e.exit_reason, NULL::boolean, NULL::boolean, e.end_date, NULL::date,
           10000, false, NULL::date, 'x:' || e.id::text
      FROM public.employee_employment_episodes e, rng
     WHERE e.end_date IS NOT NULL
       AND e.end_date BETWEEN rng.f AND rng.t
       AND e.exit_reason IN ('resigned', 'dismissed', 'backout', 'awol_permanent')
       AND NOT EXISTS (
         SELECT 1 FROM public.guard_movement_reports m
          WHERE m.guard_id = e.employee_id
            AND m.movement_type = e.exit_reason
            AND m.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
            AND m.effective_date BETWEEN COALESCE(e.start_date, e.end_date - 120)
                                     AND e.end_date + 30
       )

    UNION ALL
    SELECT c.event_source, c.movement_id, c.guard_id, c.movement_type, c.stat_day, c.prior_status, c.target_status,
           c.desirable, c.may_reapply, c.effective_date, c.expected_return, c.units, c.estimated, c.import_run_day, c.event_key
      FROM c

    UNION ALL
    SELECT d.event_source, d.movement_id, d.guard_id, d.movement_type, d.stat_day, d.prior_status, d.target_status,
           d.desirable, d.may_reapply, d.effective_date, d.expected_return, d.units, d.estimated, d.import_run_day, d.event_key
      FROM d
  ) x
$$;

COMMENT ON FUNCTION public._deployment_stat_event_rows(date, date) IS
  'The statistics event expansion for stat days p_from..p_to (NULL = unbounded). Exact movements and sheet-dated exits carry units = 10000; weekly-import movements still dated by the import (arm C) and import returns to duty (arm D) are spread over the run window (units sum to 10000 per event, estimated = true, import_run_day = the run). event_key identifies the event (m:<movement>, x:<episode>, r:<audit row>) so callers can count events, not rows. The single source of v_deployment_stat_events and deployment_stat_events_for_day(). Service role only.';

REVOKE ALL ON FUNCTION public._deployment_stat_event_rows(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._deployment_stat_event_rows(date, date) TO service_role;

-- ============================================================================================================
-- 8. v_deployment_stat_events  (the live 11 columns in order, then units / estimated / import_run_day appended)
-- ============================================================================================================
-- CREATE OR REPLACE VIEW resets reloptions, so security_invoker is restated (the #1044 trap), and the grants are
-- re-asserted: nothing session-facing reads this feed. Every day of history is expanded, so it is for inspection and tests;
-- compute_deployment_stats() reads deployment_stat_events_for_day() instead.
CREATE OR REPLACE VIEW public.v_deployment_stat_events
WITH (security_invoker = true) AS
  SELECT e.event_source, e.movement_id, e.guard_id, e.movement_type, e.stat_day, e.prior_status, e.target_status,
         e.desirable, e.may_reapply, e.effective_date, e.expected_return,
         e.units, e.estimated, e.import_run_day
    FROM public._deployment_stat_event_rows(NULL, NULL) e;

COMMENT ON VIEW public.v_deployment_stat_events IS
  'Deployment Statistics event feed over all days: applied guard movements on their effective date (awol_unverified on expected_return + 1), roster-sheet-dated exits, and the weekly roster import''s own movements and returns SPREAD over the days since the previous import (estimated = true, units sum to 10000 per event; see _deployment_stat_event_rows). stat_day is the day the event counts on; a day''s count = sum(units) / 10000. Inspection and tests only: the rollup reads deployment_stat_events_for_day().';

REVOKE ALL ON public.v_deployment_stat_events FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.v_deployment_stat_events TO service_role;

-- ============================================================================================================
-- 9. deployment_stat_events_for_day(day)
-- ============================================================================================================
-- The same expansion for one day. The expansion picks the run window that covers the day FIRST and expands only that run's
-- estimated events (plus the exact rows of the day), so a single-day call stays cheap even with years of history.
CREATE OR REPLACE FUNCTION public.deployment_stat_events_for_day(p_day date)
RETURNS TABLE (
  event_source    text,
  movement_id     uuid,
  guard_id        uuid,
  movement_type   text,
  stat_day        date,
  prior_status    text,
  target_status   text,
  desirable       boolean,
  may_reapply     boolean,
  effective_date  date,
  expected_return date,
  units           integer,
  estimated       boolean,
  import_run_day  date,
  event_key       text
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT e.event_source, e.movement_id, e.guard_id, e.movement_type, e.stat_day, e.prior_status, e.target_status,
         e.desirable, e.may_reapply, e.effective_date, e.expected_return, e.units, e.estimated, e.import_run_day, e.event_key
    FROM public._deployment_stat_event_rows(p_day, p_day) e
$$;

COMMENT ON FUNCTION public.deployment_stat_events_for_day(date) IS
  'The statistics events that count on one day (exact rows with units = 10000, spread import rows with their share), same columns as v_deployment_stat_events plus event_key. Read by compute_deployment_stats() and the rollup''s source check; a day''s count = sum(units) / 10000, distinct events = count(DISTINCT event_key). Service role only.';

REVOKE ALL ON FUNCTION public.deployment_stat_events_for_day(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deployment_stat_events_for_day(date) TO service_role;

-- ============================================================================================================
-- 10. compute_deployment_stats(date)
-- ============================================================================================================
-- The body is the LIVE definition (prod md5 of prosrc 42b608e157a14bc779eabe5087b34fdd = the body in
-- 20261012120100_sub_detachments_snapshot.sql, copied verbatim) with ONLY these changes:
--   * the zero floor: from 2026-08-13 on, section 1 (1a-1c), 1e and 9 always write their rows, zeros included, and every
--     aggregate is COALESCEd so a quiet day (or a day with other event types only) can never write NULL into the NOT NULL value;
--   * sections 1a-1d read deployment_stat_events_for_day(p_date) and count sum(units) / 10000 (1a-1c also write `estimated`);
--     1b / 1c take event_source IN ('movement', 'import'), 1d stays 'movement' (exact rows only);
--   * the deployment_stat_import_state row of the day is written in the same call (D6).
-- Sections 2-8 and 10 are untouched (section 8 warnings keep writing nothing on a quiet day: the app captures none, so a 0 would
-- be false). SECURITY DEFINER, SET search_path = public, owner and ACL are kept (the live function has no other SET).
CREATE OR REPLACE FUNCTION public.compute_deployment_stats(p_date date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows          integer;
  -- First statistics day from which a quiet day writes zeros (D1); single source: _deployment_stat_zero_floor().
  c_zero_floor    constant date := public._deployment_stat_zero_floor();
  v_run_day       date;
  v_window_start  date;
  v_awaiting      boolean;
  v_batch_events  integer;
  v_batch_returns integer;
BEGIN
  -- Idempotent recompute: only this day's app rows are replaced. Sheet and
  -- manual rows for the same day survive (source is part of the PK).
  DELETE FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  ---------------------------------------------------------------------------
  -- 1. Movement events — counted on the day they HAPPENED (stat_day of
  --    deployment_stat_events_for_day, the day helper over the same expansion
  --    as v_deployment_stat_events: effective_date for applied movements,
  --    expected_return + 1 for awol_unverified, the roster sheet's exit date
  --    for sheet-only exits), and, for what the weekly roster import only
  --    reports as "this changed since last time", SPREAD over the days since
  --    the previous import (estimated; units / 10000 per event, a window sums
  --    to exactly 1). Until 2026-09-04 this block read employees_status_audit
  --    by changed_at — the day the status was TYPED — see the header of
  --    20260904110000_deployment_stats_event_day_key.sql.
  --    From the zero floor (2026-08-13) on a day with no events writes real
  --    zeros: the filing gap before it (27 Jul – 12 Aug 2026) stays "no data",
  --    so before the floor the block is still emitted only when the day has at
  --    least one event. EVERY aggregate is COALESCEd: `value` is NOT NULL, and
  --    an empty (or other-types-only) day must never produce a NULL.
  ---------------------------------------------------------------------------
  IF p_date >= c_zero_floor
     OR EXISTS (SELECT 1 FROM deployment_stat_events_for_day(p_date)) THEN
    -- 1a. Fixed scalar metrics — one count per event of the type, all event
    --     sources. The backout sub-dims need the status left behind, which
    --     only a filed movement carries: a sheet-only backout counts in
    --     'total' and in none of interview/ojt/other (the split can undercount
    --     the total, exactly like the suspension buckets). `estimated` is the
    --     part of each value that is spread from a weekly import (units / 10000).
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
    WITH ev AS (
      SELECT movement_type, prior_status, event_source, units, estimated
      FROM deployment_stat_events_for_day(p_date)
    ), c AS (
      SELECT
        COALESCE(sum(units) FILTER (WHERE movement_type = 'resigned'), 0)                       AS resigned,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'resigned' AND estimated), 0)         AS resigned_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'dismissed'), 0)                      AS dismissed,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'dismissed' AND estimated), 0)        AS dismissed_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_notice_sent'), 0)               AS awol_1st,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_notice_sent' AND estimated), 0) AS awol_1st_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_permanent'), 0)                 AS awol_4th,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_permanent' AND estimated), 0)   AS awol_4th_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'suspended'), 0)                      AS suspension,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'suspended' AND estimated), 0)        AS suspension_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'under_investigation'), 0)            AS under_inv,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'under_investigation' AND estimated), 0) AS under_inv_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'deceased'), 0)                       AS deceased,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'deceased' AND estimated), 0)         AS deceased_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_interview'), 0)                   AS bo_interview,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_interview' AND estimated), 0)     AS bo_interview_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_ojt'), 0)                         AS bo_ojt,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_ojt' AND estimated), 0)           AS bo_ojt_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND event_source = 'movement'
                                      AND prior_status IS DISTINCT FROM 'for_interview'
                                      AND prior_status IS DISTINCT FROM 'for_ojt'), 0)          AS bo_other,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND event_source = 'movement'
                                      AND prior_status IS DISTINCT FROM 'for_interview'
                                      AND prior_status IS DISTINCT FROM 'for_ojt' AND estimated), 0) AS bo_other_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'), 0)                        AS bo_total,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout' AND estimated), 0)          AS bo_total_e
      FROM ev
    )
    SELECT p_date, v.metric_key, v.dim, round(v.units / 10000.0, 4), round(v.units_e / 10000.0, 4), 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('resigned',            'total',     c.resigned,     c.resigned_e),
      ('dismissed',           'total',     c.dismissed,    c.dismissed_e),
      ('awol_notice',         '1st',       c.awol_1st,     c.awol_1st_e),
      ('awol_notice',         '4th',       c.awol_4th,     c.awol_4th_e),
      ('suspension',          'total',     c.suspension,   c.suspension_e),
      ('under_investigation', 'total',     c.under_inv,    c.under_inv_e),
      ('deceased',            'total',     c.deceased,     c.deceased_e),
      ('backout',             'interview', c.bo_interview, c.bo_interview_e),
      ('backout',             'ojt',       c.bo_ojt,       c.bo_ojt_e),
      ('backout',             'other',     c.bo_other,     c.bo_other_e),
      ('backout',             'total',     c.bo_total,     c.bo_total_e)
    ) AS v(metric_key, dim, units, units_e);

    -- 1b. movement_in — one dim per status left behind by a movement INTO
    --     duty (an assignment order or borrowing from a status that was not
    --     on duty; an AO for a guard already on duty is a transfer, not a
    --     movement in), plus the weekly import's returns to duty (estimated,
    --     event_source 'import': the guard's status went from an out-status
    --     back to on duty with no movement behind it). A sheet-only exit has
    --     no prior status. 'on duty' = ('on_duty','borrowed'), mirroring
    --     EMPLOYEE_ON_DUTY_COUNTED_STATUSES in lib/employee-statuses.ts.
    --     The ()-grouping set is a total row even on an empty day (= 0).
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
    SELECT p_date, 'movement_in',
           CASE WHEN GROUPING(prior_status) = 1 THEN 'total' ELSE prior_status END,
           round(COALESCE(sum(units), 0) / 10000.0, 4),
           round(COALESCE(sum(units) FILTER (WHERE estimated), 0) / 10000.0, 4),
           'app'
    FROM deployment_stat_events_for_day(p_date)
    WHERE stat_day = p_date
      AND event_source IN ('movement', 'import')
      AND target_status IN ('on_duty', 'borrowed')
      AND prior_status NOT IN ('on_duty', 'borrowed')
      AND prior_status IS NOT NULL
    GROUP BY GROUPING SETS ((prior_status), ());

    -- 1c. movement_out — one dim per status a movement OUT of duty moved the
    --     guard to (the movement type itself); the weekly import's own
    --     movements count here as estimates (event_source 'import').
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
    SELECT p_date, 'movement_out',
           CASE WHEN GROUPING(target_status) = 1 THEN 'total' ELSE target_status END,
           round(COALESCE(sum(units), 0) / 10000.0, 4),
           round(COALESCE(sum(units) FILTER (WHERE estimated), 0) / 10000.0, 4),
           'app'
    FROM deployment_stat_events_for_day(p_date)
    WHERE stat_day = p_date
      AND event_source IN ('movement', 'import')
      AND prior_status IN ('on_duty', 'borrowed')
      AND target_status NOT IN ('on_duty', 'borrowed')
      AND target_status IS NOT NULL
    GROUP BY GROUPING SETS ((target_status), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 1d. Movement-derived dims (PR3) — the desirable/undesirable, may_reapply/
  --     blacklisted and suspension-duration splits, from the movement's own
  --     checkbox / dates, now on the same stat_day as the totals above. Only
  --     answered checkboxes count (NULL = filed before the checkbox existed;
  --     never retro-labelled). Deliberately OUTSIDE the section-1 guard so the
  --     dims never depend on it. They count EXACT rows only (event_source =
  --     'movement'): the weekly import's spread never feeds a split. Each split is emitted (zeros included)
  --     whenever the day has >= 1 answered row; a day with none emits nothing
  --     (absent = no data, not zero).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH r AS (
    SELECT
      count(*) FILTER (WHERE desirable)     AS des,
      count(*) FILTER (WHERE NOT desirable) AS undes
    FROM deployment_stat_events_for_day(p_date)
    WHERE movement_type = 'resigned'
      AND event_source = 'movement'
      AND desirable IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'resigned', v.dim, v.value, 'app'
  FROM r
  CROSS JOIN LATERAL (VALUES
    ('desirable',   r.des::numeric),
    ('undesirable', r.undes::numeric)
  ) AS v(dim, value)
  WHERE r.des + r.undes > 0;

  -- dismissed may_reapply/blacklisted (unticked = blacklisted).
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH d AS (
    SELECT
      count(*) FILTER (WHERE may_reapply)     AS reap,
      count(*) FILTER (WHERE NOT may_reapply) AS blk
    FROM deployment_stat_events_for_day(p_date)
    WHERE movement_type = 'dismissed'
      AND event_source = 'movement'
      AND may_reapply IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'dismissed', v.dim, v.value, 'app'
  FROM d
  CROSS JOIN LATERAL (VALUES
    ('may_reapply', d.reap::numeric),
    ('blacklisted', d.blk::numeric)
  ) AS v(dim, value)
  WHERE d.reap + d.blk > 0;

  -- suspension duration buckets (inclusive day count).
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH s AS (
    SELECT
      count(*) FILTER (WHERE expected_return - effective_date + 1 <= 5)  AS d5,
      count(*) FILTER (WHERE expected_return - effective_date + 1 BETWEEN 6 AND 10)  AS d10,
      count(*) FILTER (WHERE expected_return - effective_date + 1 BETWEEN 11 AND 15) AS d15,
      count(*) FILTER (WHERE expected_return - effective_date + 1 > 15)  AS d_over
    FROM deployment_stat_events_for_day(p_date)
    WHERE movement_type = 'suspended'
      AND event_source = 'movement'
      AND expected_return IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'suspension', v.dim, v.value, 'app'
  FROM s
  CROSS JOIN LATERAL (VALUES
    ('5d',       s.d5::numeric),
    ('10d',      s.d10::numeric),
    ('15d',      s.d15::numeric),
    ('over_15d', s.d_over::numeric)
  ) AS v(dim, value)
  WHERE s.d5 + s.d10 + s.d15 + s.d_over > 0;

  ---------------------------------------------------------------------------
  -- 1e. status_change_unfiled — employees.status changes with NO movement
  --     behind them (no guard_movement_reports row reviewed within two
  --     minutes of the flip): the weekly roster reseed and manual profile
  --     edits. They carry no movement date, so they count on the day they
  --     were RECORDED, as their own metric — never as movement_in/out.
  --     Exits among them ARE dated by the sheet and are counted above (source
  --     (B) of v_deployment_stat_events); returns to duty, suspensions and
  --     notices among them appear nowhere else (the returns are ALSO counted,
  --     as estimates, in movement_in: the two overlap, they do not add up).
  --     From the zero floor on emitted every day (a quiet day writes
  --     total = 0); before it only when the day has >= 1 audit row.
  ---------------------------------------------------------------------------
  IF p_date >= c_zero_floor OR EXISTS (
    SELECT 1 FROM employees_status_audit
    WHERE (changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
  ) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'status_change_unfiled',
           CASE WHEN GROUPING(a.new_status) = 1 THEN 'total' ELSE a.new_status END,
           count(*), 'app'
    FROM employees_status_audit a
    WHERE (a.changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
      AND a.new_status IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM guard_movement_reports m
        WHERE m.guard_id = a.employee_id
          AND m.reviewed_at BETWEEN a.changed_at - interval '2 minutes'
                                AND a.changed_at + interval '2 minutes'
      )
    GROUP BY GROUPING SETS ((a.new_status), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 2. demand_snapshots — temporary-out mix and lacking relievers.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM demand_snapshots WHERE snapshot_date = p_date) THEN
    -- 2a. temporary_out by status bucket + total.
    --     status_sus_rtb is LEGACY and excluded from every dim incl. total.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH s AS (
      SELECT
        COALESCE(sum(status_trg), 0)        AS trg,
        COALESCE(sum(status_201), 0)        AS s201,
        COALESCE(sum(status_susp), 0)       AS susp,
        COALESCE(sum(status_int), 0)        AS int_,
        COALESCE(sum(status_ojt), 0)        AS ojt,
        COALESCE(sum(status_sl), 0)         AS sl,
        COALESCE(sum(status_el), 0)         AS el,
        COALESCE(sum(status_vl), 0)         AS vl,
        COALESCE(sum(status_rtb), 0)        AS ui,
        COALESCE(sum(status_ptry_mtry), 0)  AS ptry_mtry,
        COALESCE(sum(status_awol), 0)       AS awol,
        COALESCE(sum(status_other), 0)      AS other
      FROM demand_snapshots
      WHERE snapshot_date = p_date
    )
    SELECT p_date, 'temporary_out', v.dim, v.value, 'app'
    FROM s
    CROSS JOIN LATERAL (VALUES
      ('trg',       s.trg::numeric),
      ('201',       s.s201::numeric),
      ('susp',      s.susp::numeric),
      ('int',       s.int_::numeric),
      ('ojt',       s.ojt::numeric),
      ('sl',        s.sl::numeric),
      ('el',        s.el::numeric),
      ('vl',        s.vl::numeric),
      ('ui',        s.ui::numeric),
      ('ptry_mtry', s.ptry_mtry::numeric),
      ('awol',      s.awol::numeric),
      ('other',     s.other::numeric),
      ('total',     (s.trg + s.s201 + s.susp + s.int_ + s.ojt + s.sl + s.el
                     + s.vl + s.ui + s.ptry_mtry + s.awol + s.other)::numeric)
    ) AS v(dim, value);

    -- 2b. lacking_relievers_4_1 / _6_1 per client group + total (fixed 4:1 / 6:1, fractional, 2 dp — sheet
    --     continuity). Sub-detachments spec §5.5: a STAMPED pool counts once, at its main's row and the main's
    --     reporting dimension, on the D5 weekly basis with today's pooled cushion; stamped sub rows are skipped.
    --     LEGACY rows (pool_detachment_id NULL, i.e. every day before 2026-10-12) keep the old numerator EXACTLY —
    --     the nightly rollup rebuilds 120 trailing days (lib/deployment-stats/rollup.ts:47,206) and must not move
    --     pre-launch history. Clamped per pool, then summed.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH g AS (
      SELECT
        client_group_for_detachment(c.name, d.area, d.city, d.name) AS grp,
        CASE WHEN ds.pool_detachment_id IS NULL THEN
               GREATEST(0, COALESCE(ds.req_reliever_4_1, 0) - COALESCE(ds.actual_reliever, 0))
             ELSE
               GREATEST(0, (COALESCE(ds.pool_week_peak_ds, 0) + COALESCE(ds.pool_week_peak_ns, 0) - COALESCE(ds.pool_week_red, 0))::numeric / 4
                           - GREATEST(0, COALESCE(ds.pool_on_duty, 0)
                                         - (COALESCE(ds.pool_reg_ds, 0) + COALESCE(ds.pool_reg_ns, 0) + COALESCE(ds.pool_aug_ds, 0) + COALESCE(ds.pool_aug_ns, 0))))
        END AS short_4_1,
        CASE WHEN ds.pool_detachment_id IS NULL THEN
               GREATEST(0, COALESCE(ds.req_reliever_6_1, 0) - COALESCE(ds.actual_reliever, 0))
             ELSE
               GREATEST(0, (COALESCE(ds.pool_week_peak_ds, 0) + COALESCE(ds.pool_week_peak_ns, 0) - COALESCE(ds.pool_week_red, 0))::numeric / 6
                           - GREATEST(0, COALESCE(ds.pool_on_duty, 0)
                                         - (COALESCE(ds.pool_reg_ds, 0) + COALESCE(ds.pool_reg_ns, 0) + COALESCE(ds.pool_aug_ds, 0) + COALESCE(ds.pool_aug_ns, 0))))
        END AS short_6_1
      FROM demand_snapshots ds
      JOIN detachments d ON d.id = ds.detachment_id
      LEFT JOIN clients c ON c.id = d.client_id
      WHERE ds.snapshot_date = p_date
        AND (ds.pool_detachment_id IS NULL OR ds.pool_detachment_id = ds.detachment_id)
    ), rolled AS (
      SELECT
        CASE WHEN GROUPING(grp) = 1 THEN 'total' ELSE grp END AS dim,
        sum(short_4_1) AS v41,
        sum(short_6_1) AS v61
      FROM g
      GROUP BY GROUPING SETS ((grp), ())
    )
    -- req_reliever_6_1 is a repeating decimal (headcount / 6), so the sums come
    -- back with a 20-digit tail. Round to the sheet's 2dp so the stored value
    -- and every chart tooltip agree.
    SELECT p_date, m.metric_key, rolled.dim, round(m.value, 2), 'app'
    FROM rolled
    CROSS JOIN LATERAL (VALUES
      ('lacking_relievers_4_1', rolled.v41),
      ('lacking_relievers_6_1', rolled.v61)
    ) AS m(metric_key, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 3. awol_cases — daily STOCK of open cases by notice sequence.
  --    ⚠️ current_notice_sequence is the case's CURRENT sequence, not its
  --    sequence as of p_date (awol_notices, which would carry date_sent, is
  --    empty). Historical days therefore show today's sequence mix; the count
  --    of open cases per day is exact, the by-sequence split is approximate.
  ---------------------------------------------------------------------------
  IF EXISTS (
    SELECT 1 FROM awol_cases
    WHERE (created_at AT TIME ZONE 'Asia/Manila')::date <= p_date
  ) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'awol_cases_open_by_seq',
           CASE WHEN GROUPING(current_notice_sequence) = 1
                THEN 'total'
                ELSE COALESCE(current_notice_sequence, 0)::text END,
           count(*), 'app'
    FROM awol_cases
    WHERE (created_at AT TIME ZONE 'Asia/Manila')::date <= p_date
      AND (closed_at IS NULL
           OR (closed_at AT TIME ZONE 'Asia/Manila')::date > p_date)
    GROUP BY GROUPING SETS ((current_notice_sequence), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 4. guard_balance — straight copies of the existing KPI snapshots so the
  --    Statistics page never has to fan out to a second table.
  --    kpi_daily_snapshots.value is nullable and IS null on some early days
  --    (e.g. idof_deployed on 2026-04-11); a null would violate the stats
  --    table's NOT NULL, so those days are simply absent from the series.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'guard_balance',
         CASE k.kpi_key
           WHEN 'active_workforce_count' THEN 'active_workforce'
           WHEN 'idof_deployed_total'    THEN 'idof_deployed'
           WHEN 'idof_authorized_total'  THEN 'idof_authorized'
         END,
         k.value, 'app'
  FROM kpi_daily_snapshots k
  WHERE k.day = p_date
    AND k.value IS NOT NULL
    AND k.kpi_key IN ('active_workforce_count', 'idof_deployed_total',
                      'idof_authorized_total');

  ---------------------------------------------------------------------------
  -- 5. beyond_12h — TWO independent partitions of the same day's extensions:
  --    relief proxy (client_request | hazard) and hour bucket (le4h | gt4h).
  --    Do not add dims across the two partitions; 'total' is the day's count.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM duty_extensions WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH e AS (
      SELECT relief_arrived, extension_hours
      FROM duty_extensions
      WHERE work_date = p_date
    ), c AS (
      SELECT
        count(*) FILTER (WHERE relief_arrived IS TRUE)      AS client_request,
        count(*) FILTER (WHERE relief_arrived IS NOT TRUE)  AS hazard,
        count(*) FILTER (WHERE extension_hours <= 4)        AS le4h,
        count(*) FILTER (WHERE extension_hours > 4)         AS gt4h,
        count(*)                                            AS total
      FROM e
    )
    SELECT p_date, 'beyond_12h', v.dim, v.value, 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('client_request', c.client_request::numeric),
      ('hazard',         c.hazard::numeric),
      ('le4h',           c.le4h::numeric),
      ('gt4h',           c.gt4h::numeric),
      ('total',          c.total::numeric)
    ) AS v(dim, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 6. unmanned_post — ⚠️ unmanned_post_reviews rows are LAZY (they exist only
  --    where a review was filed), so these are FILED REVIEWS, an undercount of
  --    true unmanned posts. Labelled as such on the page.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM unmanned_post_reviews WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH c AS (
      SELECT
        count(*) FILTER (WHERE COALESCE(actual_count, 0) = 0) AS total_post,
        count(*) FILTER (WHERE actual_count > 0
                           AND actual_count < expected_count) AS partial,
        count(*)                                              AS filed
      FROM unmanned_post_reviews
      WHERE work_date = p_date
    )
    SELECT p_date, 'unmanned_post', v.dim, v.value, 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('total_post', c.total_post::numeric),
      ('partial',    c.partial::numeric),
      ('filed',      c.filed::numeric)
    ) AS v(dim, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 7. biometric_violation — dims by violation_type. ⚠️ one import only.
  --    Guarded: an empty GROUPING SETS still yields the ()-row, which would
  --    write a phantom total=0 on every day the pipeline never covered.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM biometric_violations WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'biometric_violation',
           CASE WHEN GROUPING(violation_type) = 1
                THEN 'total' ELSE violation_type END,
           count(*), 'app'
    FROM biometric_violations
    WHERE work_date = p_date
      AND violation_type IS NOT NULL
    GROUP BY GROUPING SETS ((violation_type), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 8. warning — employee_offenses kind='warning'. Currently always 0 rows;
  --    kept so the metric starts populating the day warnings get recorded.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'warning', 'total', count(*), 'app'
  FROM employee_offenses
  WHERE date_reported = p_date
    AND kind = 'warning'
  HAVING count(*) > 0;

  ---------------------------------------------------------------------------
  -- 9. accessibility_filed — app-era proxy for the sheet's A–F categories
  --    (no A–F vocabulary exists app-side; travel time is free text).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'accessibility_filed', '', count(*), 'app'
  FROM accessibility_reports
  WHERE (submitted_at AT TIME ZONE 'Asia/Manila')::date = p_date
  HAVING count(*) > 0 OR p_date >= c_zero_floor;

  ---------------------------------------------------------------------------
  -- 10. gds_without_dayoff_4_1 — see compute_gds_without_dayoff (bounded
  --     streaks, deliberate lower bound since 20260817170000).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'gds_without_dayoff_4_1', '',
         compute_gds_without_dayoff(p_date), 'app'
  WHERE EXISTS (
    SELECT 1 FROM v_dtr_consecutive_streaks WHERE work_date = p_date
  );

  ---------------------------------------------------------------------------
  -- 11. deployment_stat_import_state — the "awaiting next import" marker of the
  --     day, written in the SAME call as the day's numbers so the two commit
  --     together (an import not rolled up yet, a half-finished rollup or a
  --     failed cron all keep reading "awaiting"). For every day from the zero
  --     floor on:
  --       * no run day on or after p_date at compute time  -> awaiting = true
  --       * otherwise the covering run day (the first run day >= p_date), its
  --         window start and its batch sizes: the import movements it spread
  --         (arm C) and the returns it spread (arm D), counted as events;
  --       * a day before the very first import window (the first window starts
  --         at most 6 days before its run day) is covered by no import and
  --         never will be: awaiting = false, run_day NULL.
  ---------------------------------------------------------------------------
  IF p_date >= c_zero_floor THEN
    SELECT w.run_day, w.window_start
      INTO v_run_day, v_window_start
      FROM (SELECT DISTINCT iw.run_day, iw.window_start
              FROM _deployment_stat_import_windows() iw) w
     WHERE w.run_day >= p_date
     ORDER BY w.run_day
     LIMIT 1;
    v_awaiting := NOT FOUND;

    IF NOT v_awaiting AND p_date >= v_window_start THEN
      SELECT count(DISTINCT e.event_key) FILTER (WHERE e.movement_id IS NOT NULL),
             count(DISTINCT e.event_key) FILTER (WHERE e.movement_id IS NULL)
        INTO v_batch_events, v_batch_returns
        FROM _deployment_stat_event_rows(v_window_start, v_run_day) e
       WHERE e.import_run_day = v_run_day;
    ELSE
      v_run_day := NULL;
      v_window_start := NULL;
    END IF;

    INSERT INTO deployment_stat_import_state (day, awaiting, run_day, window_start, batch_events, batch_returns, computed_at)
    VALUES (p_date, v_awaiting, v_run_day, v_window_start, v_batch_events, v_batch_returns, now())
    ON CONFLICT (day) DO UPDATE
      SET awaiting      = EXCLUDED.awaiting,
          run_day       = EXCLUDED.run_day,
          window_start  = EXCLUDED.window_start,
          batch_events  = EXCLUDED.batch_events,
          batch_returns = EXCLUDED.batch_returns,
          computed_at   = EXCLUDED.computed_at;
  END IF;

  SELECT count(*) INTO v_rows
  FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  RETURN v_rows;
END;
$$;

COMMENT ON FUNCTION public.compute_deployment_stats(date) IS
  'Recomputes every source=''app'' row in deployment_stat_daily for one PHT calendar day and returns the row count. Idempotent (deletes the day''s app rows first); sheet/manual rows for the same day are untouched. Movement metrics count events on the day they happened (deployment_stat_events_for_day / v_deployment_stat_events: effective_date, awol_unverified on expected_return + 1, roster-sheet exit dates for exits with no movement), never on the day they were encoded; what the weekly roster import only reports as "changed since last time" (its movements and its returns to duty) is SPREAD over the days since the previous import in exact units of 1/10000 and recorded in `estimated`. From 2026-08-13 on a quiet day writes zeros for every movement metric, status_change_unfiled and accessibility_filed (never NULL); before it nothing is written for a day without events. Status changes with no movement behind them are their own metric, status_change_unfiled, on the day they were recorded (the returns among them are also counted, as estimates, in movement_in: the two overlap). Also emits the movement-derived dims (resigned desirable/undesirable, dismissed may_reapply/blacklisted, suspension 5d/10d/15d/over_15d: answered checkboxes / exact rows only) and, from the floor on, the day''s deployment_stat_import_state row. Scheduled nightly as deployment-stats-daily, which recomputes a trailing window so late filings land on their day.';

REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;

-- F11: the coverage panel counts distinct days per metric; from the zero floor on that includes the zero-filled days.
COMMENT ON VIEW public.v_deployment_stat_coverage IS
  'Per-metric, per-source coverage summary of deployment_stat_daily (distinct days + first/last day). `days` counts every day with a row, and since 20261103140000 that includes the zero-filled days (a day with no movements still has a 0 row from 2026-08-13 on), so it reads as "days computed", not "days with activity". Feeds the Data Coverage panel on /dashboard/admin/deployment/statistics.';

-- The nightly route recomputes a 120-day trailing window, and a day now costs more than it did (the day expansion and the import
-- state), so its duration baseline (an EMA) would flag the first runs as slow. Reset it; the first run re-seeds. Same as 20260904110000.
DELETE FROM app_settings
WHERE key IN (
  'cron.health.deployment-stats-daily.duration_baseline_ms',
  'cron.health.deployment-stats-daily.last_duration_ms'
);

DO $verify_stats_import$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_cfg text[];
  v_opts text[];
  f text;
BEGIN
  SELECT reloptions INTO v_opts FROM pg_class WHERE oid = 'public.v_deployment_stat_events'::regclass;
  IF v_opts IS NULL OR NOT (v_opts @> ARRAY['security_invoker=true']) THEN problems := problems || 'v_deployment_stat_events lost security_invoker'::text; END IF;
  IF has_table_privilege('anon', 'public.v_deployment_stat_events', 'SELECT') OR has_table_privilege('authenticated', 'public.v_deployment_stat_events', 'SELECT') THEN
    problems := problems || 'v_deployment_stat_events readable by a session role'::text;
  END IF;
  IF NOT has_table_privilege('service_role', 'public.v_deployment_stat_events', 'SELECT') THEN problems := problems || 'service_role cannot read v_deployment_stat_events'::text; END IF;

  FOREACH f IN ARRAY ARRAY['public._deployment_stat_zero_floor()', 'public._deployment_stat_import_windows()', 'public._deployment_stat_event_rows(date,date)',
                           'public.deployment_stat_events_for_day(date)', 'public.compute_deployment_stats(date)',
                           'public.begin_roster_import_run()', 'public.finish_roster_import_run(bigint,boolean)', 'public.roster_import_movement_record()']
  LOOP
    IF has_function_privilege('anon', f::regprocedure, 'EXECUTE') OR has_function_privilege('authenticated', f::regprocedure, 'EXECUTE') THEN
      problems := problems || (f || ' executable by a session role')::text;
    END IF;
    IF NOT has_function_privilege('service_role', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' not executable by service_role')::text; END IF;
  END LOOP;

  -- R1-B1: finish_roster_import_run changed signature; exactly one function of that name may exist (a left-over one-argument
  -- version would be a second overload for a PostgREST call that names only p_run_id).
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'finish_roster_import_run' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'finish_roster_import_run has more than one overload'::text;
  END IF;

  SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure;
  IF v_cfg IS NULL OR NOT (v_cfg @> ARRAY['search_path=public']) THEN problems := problems || 'compute_deployment_stats lost search_path = public'::text; END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) THEN problems := problems || 'compute_deployment_stats is not SECURITY DEFINER'::text; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'deployment_stat_import_state' AND policyname = 'deployment_stat_import_state_read'
                   AND roles = '{authenticated}' AND qual = 'true') THEN
    problems := problems || 'deployment_stat_import_state_read is not the plain authenticated read'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'deployment_stats_import_spread postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $verify_stats_import$;

-- Recompute the zero-filled era so the new numbers (zeros, the import spread, the returns) replace what the old function wrote.
-- compute_deployment_stats is idempotent per day and sheet/manual rows survive. Floor (2026-08-13) to yesterday PHT: days before the
-- floor are unchanged by construction (no window reaches them), so they are not touched.
-- replay-ok: pure recompute — no prod-keyed ids, no assertions, no RAISE; on an empty database every day writes only its zero
-- rows and the loop completes silently (zero rows is not an error).
DO $$
DECLARE
  d date;
BEGIN
  FOR d IN
    SELECT generate_series(
      public._deployment_stat_zero_floor(),
      ((now() AT TIME ZONE 'Asia/Manila')::date - 1),
      '1 day'
    )::date
  LOOP
    PERFORM compute_deployment_stats(d);
  END LOOP;
END $$;
