-- Bounded duty streaks, part 2 — the Guard Fatigue anomaly and the streak RPCs.
--
-- THE DEFECT (the same one PR1.5 fixed for `gds_without_dayoff_4_1`, in a
-- second place). v_dtr_consecutive_streaks builds its islands out of
-- dtr_entries rows, so a streak also "starts" wherever the DTR data merely
-- begins — a detachment's first ever filing, a guard's transfer-in, a filing
-- gap. Those streaks are LEFT-CENSORED: we cannot see whether the guard rested
-- the day before, so asserting a violation from one is unsupported.
--
-- 20260817170000 taught compute_gds_without_dayoff() to require a BOUNDED
-- streak. It did not touch v_dtr_duty_streak_current, which is what
-- get_current_duty_streaks() reads and therefore what the Guard Fatigue
-- anomaly rule (lib/dashboard/anomalies/rules/fatigue.ts, threshold 14) reads.
-- Measured on live data 2026-08-17: the rule flagged 21 guards, of which 18
-- were left-censored — and 14 of those 18 were the entire SLT1 roster, which
-- onboarded onto DTR on 2026-07-30 and has filed `present` for every guard
-- every day since, so the whole detachment showed one identical 18-day
-- "streak" that is purely an artifact of the data start date. For all 18 there
-- is NO dtr_entries row at all on the day before the streak began — not an
-- `absent` row, nothing. 86% false positives on a card whose whole job is to
-- be believed.
--
-- THE FIX, in three parts:
--
--   1. duty_streak_is_bounded(guard_id, day_before) — the bounded predicate,
--      lifted verbatim out of compute_gds_without_dayoff into ONE function so
--      that Statistics, the anomaly card and the SA reports can never drift
--      apart on what "bounded" means. compute_gds_without_dayoff is rewritten
--      to call it; the predicate is byte-for-byte the same logic, so the
--      metric's stored values do not change and nothing is recomputed here.
--
--   2. `streak_bounded` is surfaced on v_dtr_duty_streak_current and on both
--      streak RPCs, and get_current_duty_streaks() gains an opt-in
--      `p_bounded_only` filter. Surfacing beats filtering at this layer: the
--      RPCs feed five different callers with different needs (see below), so
--      the honest thing is to publish the fact and let each caller decide.
--
--   3. non_compliance_load() passes `streak_bounded` through on both of its
--      streak payloads. Its bands are deliberately NOT filtered — see the
--      note at the bottom of this file.
--
-- WHO USES WHAT, after this migration:
--   * Guard Fatigue anomaly (>= 14) ....... p_bounded_only => true. It asserts
--     "this guard is on a dangerous streak right now"; an unprovable assertion
--     is worse than none, and 18 of 21 were unprovable.
--   * SA Non-Compliance 7-day deviations .. NOT filtered, LABELLED. These rows
--     carry SA-entered deviation_actions keyed `seven_day:<guard>:<date>`;
--     dropping them would strand those notes and would also hide a guard whose
--     day-0 rest simply was not filed. They render as "start unverified".
--   * SA Non-Compliance 5-6 day warnings .. NOT filtered and NOT labelled. That
--     band is preventive ("this guard hits day 7 in a day or two — schedule a
--     rest day"), and that call is just as valid when day 0 is unobserved. It
--     asserts nothing about the past, so there is nothing to qualify.
--   * Fatigue Watch supervisor card ....... NOT filtered; reports the bounded
--     subset alongside the total.
--   * Guard's own streak (self-service) ... NOT filtered. Informational.

-- ---------------------------------------------------------------------------
-- 1. The shared bounded predicate
-- ---------------------------------------------------------------------------

-- SECURITY DEFINER on purpose. Boundedness is a property of the streak, not of
-- who is asking: under invoker semantics a caller who can see the streak but
-- not the guard's dtr_entries row for the prior day would silently read
-- "unbounded" and the streak would vanish from their view. Definer makes the
-- answer identical for every caller. It leaks nothing beyond a single boolean
-- about (guard, date), and execute is revoked from anon/public below.
CREATE OR REPLACE FUNCTION public.duty_streak_is_bounded(
  p_guard_id   uuid,
  p_day_before date
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  -- A NULL p_day_before (no streak) falls through both EXISTS as false, which
  -- is the right answer: nothing observed => not bounded.
  SELECT EXISTS (
    -- An observed rest day filed on the DTR. Deliberately NOT 'absent' —
    -- being absent is not resting.
    SELECT 1
    FROM dtr_entries r
    WHERE r.guard_id  = p_guard_id
      AND r.work_date = p_day_before
      AND r.status IN ('day_off', 'leave', 'holiday')
  )
  OR EXISTS (
    -- ...or an acknowledged leave movement covering that day. This mirrors the
    -- exact predicate v_dtr_consecutive_streaks itself uses to drop leave days,
    -- so the bounded test and the streak builder can never disagree about what
    -- counts as leave.
    SELECT 1
    FROM guard_movement_reports m
    WHERE m.guard_id = p_guard_id
      AND m.movement_type IN (
        'on_sick_leave','on_emergency_leave','on_vacation_leave',
        'on_maternity_leave','on_training_leave'
      )
      AND m.review_status = 'acknowledged'
      AND p_day_before >= m.effective_date
      AND (m.expected_return IS NULL OR p_day_before < m.expected_return)
  );
$$;

COMMENT ON FUNCTION public.duty_streak_is_bounded(uuid, date) IS
  'True when a consecutive-duty streak is BOUNDED — i.e. p_day_before (the day immediately before the streak started) is an observed rest day for that guard: a dtr_entries row with status day_off/leave/holiday, or an acknowledged leave movement covering it. No row at all = unobserved = not bounded, so streaks that merely start where the DTR data starts are excluded. Single source of truth for compute_gds_without_dayoff, v_dtr_duty_streak_current and the streak RPCs.';

REVOKE ALL ON FUNCTION public.duty_streak_is_bounded(uuid, date) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.duty_streak_is_bounded(uuid, date) TO authenticated, service_role;


-- ---------------------------------------------------------------------------
-- 2. compute_gds_without_dayoff — same behaviour, one predicate
-- ---------------------------------------------------------------------------
-- Rewritten to call the helper. The inlined predicate it replaces was
-- identical, so every stored gds_without_dayoff_4_1 value stays exactly as
-- 20260817170000 left it and no recompute is needed here.

CREATE OR REPLACE FUNCTION public.compute_gds_without_dayoff(
  p_date      date,
  p_threshold integer DEFAULT 7
) RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT count(DISTINCT s.guard_id)::integer
  FROM v_dtr_consecutive_streaks s
  WHERE s.work_date = p_date
    AND s.duty_streak_days >= p_threshold
    -- streak_start = work_date - (duty_streak_days - 1), so the day before it
    -- is work_date - duty_streak_days.
    AND public.duty_streak_is_bounded(
          s.guard_id, s.work_date - (s.duty_streak_days)::int);
$$;

COMMENT ON FUNCTION public.compute_gds_without_dayoff(date, integer) IS
  'Guards-without-day-off count for deployment stats: distinct guards whose consecutive duty streak ending on p_date reaches p_threshold days (default 7, matching non_compliance_load) AND whose streak is BOUNDED per duty_streak_is_bounded(). Left-censored streaks that merely start where the DTR data starts are excluded, so the figure is a deliberate lower bound.';

REVOKE ALL ON FUNCTION public.compute_gds_without_dayoff(date, integer) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.compute_gds_without_dayoff(date, integer) TO service_role;


-- ---------------------------------------------------------------------------
-- 3. v_dtr_duty_streak_current — publish streak_bounded
-- ---------------------------------------------------------------------------
-- security_invoker is restated explicitly: CREATE OR REPLACE VIEW RESETS any
-- reloption the statement does not repeat (scripts/check-view-invoker.mjs).
-- Grants are restated for the same reason — see the REVOKE section below.
-- streak_bounded is appended LAST so the replace is column-compatible.

CREATE OR REPLACE VIEW public.v_dtr_duty_streak_current
WITH (security_invoker = true) AS
WITH latest AS (
  SELECT DISTINCT ON (guard_id)
    guard_id,
    detachment_id,
    work_date,
    duty_streak_days,
    off_streak_days,
    shift
  FROM public.v_dtr_consecutive_streaks
  ORDER BY guard_id, work_date DESC
)
SELECT
  guard_id,
  detachment_id,
  work_date              AS latest_work_date,
  duty_streak_days       AS current_duty_streak,
  shift,
  public.duty_streak_is_bounded(
    guard_id, work_date - (duty_streak_days)::int) AS streak_bounded
FROM latest
WHERE duty_streak_days IS NOT NULL;


-- ---------------------------------------------------------------------------
-- 4. The two definer streak RPCs — publish streak_bounded
-- ---------------------------------------------------------------------------
-- A RETURNS TABLE column cannot be added by CREATE OR REPLACE, so both are
-- dropped and recreated (which also drops their grants — restated below).
--
-- Deploy-order safe in BOTH directions, so this can land before the app ships:
--   * the new p_bounded_only param is appended last WITH A DEFAULT, so the
--     currently-deployed callers — which all pass named args — still resolve;
--   * the new return column is extra JSON the deployed supabase-js callers
--     ignore.

DROP FUNCTION IF EXISTS public.get_consecutive_streaks(uuid, uuid[], date, date);

CREATE FUNCTION public.get_consecutive_streaks(
  p_guard_id       uuid    default null,
  p_detachment_ids uuid[]  default null,
  p_start          date    default null,
  p_end            date    default null
) returns table (
  guard_id         uuid,
  detachment_id    uuid,
  work_date        date,
  duty_streak_days bigint,
  off_streak_days  bigint,
  shift            text,
  streak_bounded   boolean
)
language plpgsql security definer stable
set search_path = public
as $$
begin
  if not public.is_active_user() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  return query
    select s.guard_id, s.detachment_id, s.work_date,
           s.duty_streak_days, s.off_streak_days, s.shift,
           -- NULL (not false) on day-off rows: they have no duty streak, so
           -- "bounded" is not a question that applies to them.
           case when s.duty_streak_days is null then null
                else public.duty_streak_is_bounded(
                       s.guard_id, s.work_date - (s.duty_streak_days)::int)
           end as streak_bounded
    from public.v_dtr_consecutive_streaks s
    where (p_guard_id is null or s.guard_id = p_guard_id)
      and (p_detachment_ids is null or s.detachment_id = any(p_detachment_ids))
      and (p_start is null or s.work_date >= p_start)
      and (p_end   is null or s.work_date <= p_end);
end;
$$;

DROP FUNCTION IF EXISTS public.get_current_duty_streaks(uuid[], uuid, int, date);

CREATE FUNCTION public.get_current_duty_streaks(
  p_detachment_ids uuid[]  default null,
  p_guard_id       uuid    default null,
  p_min_streak     int     default null,
  p_since          date    default null,
  -- true  => only streaks we can prove began after an observed rest day
  -- false => only left-censored streaks (diagnostics)
  -- null  => no filter, the pre-existing behaviour
  p_bounded_only   boolean default null
) returns table (
  guard_id            uuid,
  detachment_id       uuid,
  latest_work_date    date,
  current_duty_streak bigint,
  shift               text,
  streak_bounded      boolean
)
language plpgsql security definer stable
set search_path = public
as $$
begin
  if not public.is_active_user() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  return query
    select d.guard_id, d.detachment_id, d.latest_work_date,
           d.current_duty_streak, d.shift, d.streak_bounded
    from public.v_dtr_duty_streak_current d
    where (p_detachment_ids is null or d.detachment_id = any(p_detachment_ids))
      and (p_guard_id     is null or d.guard_id = p_guard_id)
      and (p_min_streak   is null or d.current_duty_streak >= p_min_streak)
      and (p_since        is null or d.latest_work_date >= p_since)
      and (p_bounded_only is null or d.streak_bounded = p_bounded_only);
end;
$$;

COMMENT ON FUNCTION public.get_current_duty_streaks(uuid[], uuid, int, date, boolean) IS
  'Current consecutive-duty streak per guard, gated by is_active_user(). streak_bounded says whether the streak began after an OBSERVED rest day; pass p_bounded_only => true to drop left-censored streaks (streaks that merely start where the DTR data starts). Leave it null to keep every row and decide in the caller.';

revoke all on function public.get_consecutive_streaks(uuid, uuid[], date, date) from public, anon;
revoke all on function public.get_current_duty_streaks(uuid[], uuid, int, date, boolean) from public, anon;
grant execute on function public.get_consecutive_streaks(uuid, uuid[], date, date) to authenticated, service_role;
grant execute on function public.get_current_duty_streaks(uuid[], uuid, int, date, boolean) to authenticated, service_role;


-- ---------------------------------------------------------------------------
-- 5. non_compliance_load — pass streak_bounded through, filter nothing
-- ---------------------------------------------------------------------------
-- Rewritten from the live pg_get_functiondef (2026-08-18) so the four
-- non-streak subqueries survive verbatim; only the two streak payloads change,
-- each gaining a `streak_bounded` key.
--
-- WHY THE BANDS ARE NOT FILTERED HERE. Measured over the trailing 15 days
-- (2026-08-02..08-16), across every detachment:
--     duty_streak_days >= 7   495 rows / 91 guards unbounded vs 220 / 49 bounded (69% unbounded)
--     duty_streak_days 5-6    313 rows / 154 guards unbounded vs 197 / 93 bounded (61% unbounded)
-- Filtering the >= 7 band would delete two thirds of a discipline-facing
-- report, strand the deviation_actions SAs have already attached to those
-- rows, and hide guards whose day-0 rest was real but unfiled. Filtering the
-- 5-6 band would be worse: it is a preventive nudge about the NEXT two days,
-- it asserts nothing about the past, and dropping it would produce a cliff
-- where a guard is warned on day 6 and then silently disappears on day 7.
-- So both bands keep every row; the app labels the unprovable >= 7 ones.

create or replace function public.non_compliance_load(
  p_detachment_ids uuid[],
  p_period_start   date,
  p_period_end     date,
  p_client_kind    text
) returns jsonb
language plpgsql
stable
set search_path = public
as $$
begin
  if not public.is_active_user() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'incidents', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'incident_date', incident_date,
        'incident_type', incident_type, 'incident_at', incident_at, 'shift', shift))
      FROM v_dtr_noncompliance_incidents
      WHERE detachment_id = ANY(p_detachment_ids)
        AND incident_date BETWEEN p_period_start AND p_period_end
        AND incident_type IN ('late_start', 'missing_end')
    ), '[]'::jsonb),
    'streaks', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'work_date', work_date,
        'duty_streak_days', duty_streak_days, 'off_streak_days', off_streak_days, 'shift', shift,
        'streak_bounded', streak_bounded))
      FROM public.get_consecutive_streaks(null, p_detachment_ids, p_period_start, p_period_end)
      WHERE duty_streak_days >= 7 OR off_streak_days >= 2
    ), '[]'::jsonb),
    'uir_deviations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'store_id', store_id,
        'deviation_date', deviation_date, 'kind', kind, 'uir_id', uir_id, 'uir_count', uir_count,
        'deviation_at', deviation_at, 'shift', shift))
      FROM v_uir_deviations
      WHERE detachment_id = ANY(p_detachment_ids)
        AND deviation_date BETWEEN p_period_start AND p_period_end
    ), '[]'::jsonb),
    'inspection_deviations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'client_kind', client_kind, 'guard_id', guard_id, 'guard_name', guard_name,
        'detachment_id', detachment_id, 'sa_id', sa_id, 'submitted_at', submitted_at,
        'haircut_flagged', haircut_flagged, 'uniform_flagged', uniform_flagged, 'bearing_low', bearing_low,
        'attitude_low', attitude_low, 'logbook_flagged', logbook_flagged, 'sec_procedures_low', sec_procedures_low))
      FROM v_inspection_deviations
      WHERE client_kind = p_client_kind
        AND detachment_id = ANY(p_detachment_ids)
        AND submitted_at >= (p_period_start::timestamptz)
        AND submitted_at <= ((p_period_end + INTERVAL '1 day')::timestamptz)
    ), '[]'::jsonb),
    'unmanned', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'detachment_id', detachment_id, 'work_date', work_date, 'shift', shift))
      FROM unmanned_post_reviews
      WHERE detachment_id = ANY(p_detachment_ids)
        AND work_date BETWEEN p_period_start AND p_period_end
        AND review_status = 'approved'
    ), '[]'::jsonb),
    'duty_warnings', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'latest_work_date', latest_work_date,
        'current_duty_streak', current_duty_streak, 'shift', shift,
        'streak_bounded', streak_bounded))
      FROM public.get_current_duty_streaks(p_detachment_ids, null, 5, null, null)
      WHERE current_duty_streak IN (5, 6)
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.non_compliance_load(uuid[], date, date, text) from public, anon;
grant execute on function public.non_compliance_load(uuid[], date, date, text) to authenticated, service_role;


-- ---------------------------------------------------------------------------
-- 6. 🚨 Close the streak read that anon has had open since June
-- ---------------------------------------------------------------------------
-- 20260604153000_rls_followup_revoke_streak_matview.sql was written to revoke
-- direct access to both streak objects once the app had been rerouted through
-- the definer RPCs above. It is in the repo, but it never reached production —
-- prod's supabase_migrations ledger has no row for it (the ledger is known to
-- be incomplete). Verified against prod on 2026-08-18: `anon` and
-- `authenticated` both still hold SELECT on the matview AND on the view, and a
-- plain REST call with the public anon key returns guard duty-streak rows:
--
--     GET /rest/v1/v_dtr_duty_streak_current?select=guard_id  ->  200, rows
--     GET /rest/v1/v_dtr_consecutive_streaks?select=guard_id  ->  200, rows
--
-- Neither object can carry RLS (a matview cannot; the view is a projection of
-- it), so the grant IS the whole access control. The deploy prerequisite that
-- migration waited on was met in June: every reader in the codebase now goes
-- through get_consecutive_streaks / get_current_duty_streaks, and nothing else
-- in the database reads either object except the definer functions above,
-- which run as the owner and are unaffected.
--
-- Idempotent, and harmless on a replay-from-zero.
revoke all on table public.v_dtr_consecutive_streaks from anon, authenticated;
revoke all on table public.v_dtr_duty_streak_current  from anon, authenticated;
grant select on table public.v_dtr_consecutive_streaks to service_role;
grant select on table public.v_dtr_duty_streak_current  to service_role;
