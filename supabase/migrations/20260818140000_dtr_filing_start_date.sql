-- "This site started filing DTR on ___" — and the three-way streak-start verdict
-- it makes possible.
--
-- THE PROBLEM. 20260818090000 taught the duty-streak surfaces to require a
-- BOUNDED streak: one whose day-before is an OBSERVED rest day. That killed 18
-- of 21 false Guard Fatigue flags. But it treats two very different blanks
-- identically:
--
--   (a) the site was not on the app yet         -> we genuinely cannot know
--   (b) the site WAS filing and a day is missing -> somebody missed a filing
--
-- Measured on live data 2026-08-17, of the 18 suppressed guards:
--   14 were case (a) — the whole SLT1 roster; that site's first DTR row is
--      2026-07-30 and the day before their run is 2026-07-29. Silence is right.
--    4 were case (b) — and one of them is the single most concerning guard in
--      the company: [name removed],, Abercrombie & Fitch MOA, **30
--      consecutive days**, hidden because one day (2026-07-17) is blank at a
--      site that had been filing since 2026-07-03. The others: [name removed]
--      (21d, Planet Sports Pavia, filing since 05-07), [name removed] (18d, McDo
--      Malabon Rizal, since 05-01), [name removed] (15d, Sports Direct Marquee, since
--      07-14).
--
-- Today the system INFERS "was this site live?" from where its data happens to
-- begin, which is circular — the same inference that produced the original
-- defect. This migration records it as a FACT instead.
--
-- THE SHAPE. Mirrors the established DAR rollout pattern
-- (`detachments.dar_enabled_at`, 20260527010300), which is already consumed as
-- a filing-start cutoff by the DAR compliance KPI. Same idea, different
-- subsystem: DAR = supervisor-authored daily activity reports; DTR/sound-off =
-- guard-filed attendance. They are deliberately separate columns.
--
-- ⚠️ NAMING — three neighbouring things that are NOT the same:
--   detachments.start_date          = the CLIENT CONTRACT start (Basic Info tab)
--   detachments.dar_enabled_at      = when DAR rollout reached this site
--   detachments.dtr_filing_start_date = when guard attendance filing began HERE
-- Do not conflate them.

-- ---------------------------------------------------------------------------
-- 1. The columns
-- ---------------------------------------------------------------------------
-- No GRANT / RLS change needed: column privileges inherit the existing
-- detachments table grants and policies (house style — see
-- 20260621130000_add_detachment_drift_reconciled_at.sql).

ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS dtr_filing_start_date date;

ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS dtr_filing_start_source text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.detachments'::regclass
      AND conname  = 'detachments_dtr_filing_start_source_check'
  ) THEN
    ALTER TABLE public.detachments
      ADD CONSTRAINT detachments_dtr_filing_start_source_check
      CHECK (dtr_filing_start_source IS NULL
             OR dtr_filing_start_source IN ('inferred', 'confirmed'));
  END IF;
END $$;

COMMENT ON COLUMN public.detachments.dtr_filing_start_date IS
  'The first day this site filed guard attendance (DTR/sound-off) in the app. Lets streak logic tell "no record because the site was not live yet" (unknowable) apart from "no record because a filing was missed" (a real gap worth flagging). NULL = never established; every blank day at this site then reads as unknowable. DISTINCT from start_date (client contract start) and from dar_enabled_at (DAR rollout).';

COMMENT ON COLUMN public.detachments.dtr_filing_start_source IS
  'How dtr_filing_start_date was set: ''inferred'' = auto-proposed from the earliest dtr_entries row and NOT yet eyeballed by a human; ''confirmed'' = a person reviewed it. The Data Completeness screen lists the inferred ones as outstanding work. NULL alongside a NULL date = never established.';

-- ---------------------------------------------------------------------------
-- 2. Seed every existing site from its earliest attendance record
-- ---------------------------------------------------------------------------
-- A proposal, not an answer — hence source='inferred'. It is the same figure a
-- human would look up first, so it makes the review a confirm-or-correct pass
-- rather than 630 lookups. Only ever fills a NULL, so re-running cannot
-- clobber a human's correction.
--
-- Plain UPDATE, no assertions: on a replay-from-zero there are no dtr_entries
-- and this touches 0 rows, which is correct rather than exceptional.
UPDATE public.detachments d
   SET dtr_filing_start_date   = f.first_day,
       dtr_filing_start_source = 'inferred'
  FROM (
    SELECT detachment_id, min(work_date) AS first_day
      FROM public.dtr_entries
     WHERE detachment_id IS NOT NULL
     GROUP BY detachment_id
  ) f
 WHERE f.detachment_id = d.id
   AND d.dtr_filing_start_date IS NULL;

-- ---------------------------------------------------------------------------
-- 3. The three-way streak-start verdict
-- ---------------------------------------------------------------------------
-- Layered ON TOP of duty_streak_is_bounded() rather than replacing it, so the
-- published Statistics metric does not move: compute_gds_without_dayoff() still
-- counts only 'rested' and is not touched by this migration.
--
--   'rested'     the day before the streak is an observed rest day. Proven.
--   'filing_gap' the site was already filing on that day but nothing was filed
--                for this guard. NOT proof of duty — but not proof of rest
--                either, and it is a paperwork failure worth surfacing. The
--                true streak may be LONGER than what we can see.
--   'unknown'    that day predates the site's filing start (or the site has no
--                filing start recorded, or the row has no detachment). Nothing
--                can be said. Stay quiet.
--
-- ⚠️ Deliberately conservative on transfers: it tests the detachment on the
-- STREAK row (where the guard is now). A guard who transferred in from an older
-- site is judged against the newer site's filing start, which can only push a
-- verdict toward 'unknown' — i.e. toward silence, never toward a false flag.
-- (A transfer with unbroken duty does not split the streak at all, so the
-- day-before is never a 'present' day at the previous site.)
CREATE OR REPLACE FUNCTION public.duty_streak_start_evidence(
  p_guard_id       uuid,
  p_day_before     date,
  p_detachment_id  uuid
) RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN public.duty_streak_is_bounded(p_guard_id, p_day_before) THEN 'rested'
    WHEN EXISTS (
      SELECT 1 FROM detachments d
       WHERE d.id = p_detachment_id
         AND d.dtr_filing_start_date IS NOT NULL
         AND p_day_before >= d.dtr_filing_start_date
    ) THEN 'filing_gap'
    ELSE 'unknown'
  END;
$$;

COMMENT ON FUNCTION public.duty_streak_start_evidence(uuid, date, uuid) IS
  'What we can say about how a consecutive-duty streak began. ''rested'' = an observed rest day precedes it (duty_streak_is_bounded). ''filing_gap'' = the site was already filing that day but no row exists for this guard — a missed filing, so the streak may in truth be longer. ''unknown'' = the day predates the site''s dtr_filing_start_date (or none is recorded) so nothing can be inferred. Alarms should act on rested+filing_gap; published metrics should count only rested.';

REVOKE ALL ON FUNCTION public.duty_streak_start_evidence(uuid, date, uuid) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.duty_streak_start_evidence(uuid, date, uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. Publish the verdict on the current-streak view
-- ---------------------------------------------------------------------------
-- security_invoker restated explicitly — CREATE OR REPLACE VIEW resets any
-- reloption the statement does not repeat (scripts/check-view-invoker.mjs).
-- streak_start_evidence appended LAST so the replace stays column-compatible.
-- Grants deliberately not re-granted: 20260818090000 revoked anon/authenticated
-- and a replace leaves that intact.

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
    guard_id, work_date - (duty_streak_days)::int) AS streak_bounded,
  public.duty_streak_start_evidence(
    guard_id, work_date - (duty_streak_days)::int, detachment_id) AS streak_start_evidence
FROM latest
WHERE duty_streak_days IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 5. The two definer streak RPCs — publish the verdict, filter on it
-- ---------------------------------------------------------------------------
-- A RETURNS TABLE column cannot be added by CREATE OR REPLACE, so both are
-- dropped and recreated (grants restated below).
--
-- Deploy-order safe in both directions, as in 20260818090000: p_evidence_in is
-- appended last WITH A DEFAULT so every deployed named-arg call still resolves,
-- and the extra return column is JSON the deployed clients ignore.
-- p_bounded_only is kept — it is exactly `p_evidence_in => ARRAY['rested']` and
-- the Statistics side still speaks in those terms.

DROP FUNCTION IF EXISTS public.get_consecutive_streaks(uuid, uuid[], date, date);

CREATE FUNCTION public.get_consecutive_streaks(
  p_guard_id       uuid    default null,
  p_detachment_ids uuid[]  default null,
  p_start          date    default null,
  p_end            date    default null
) returns table (
  guard_id              uuid,
  detachment_id         uuid,
  work_date             date,
  duty_streak_days      bigint,
  off_streak_days       bigint,
  shift                 text,
  streak_bounded        boolean,
  streak_start_evidence text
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
           -- neither question applies to them.
           case when s.duty_streak_days is null then null
                else public.duty_streak_is_bounded(
                       s.guard_id, s.work_date - (s.duty_streak_days)::int)
           end as streak_bounded,
           case when s.duty_streak_days is null then null
                else public.duty_streak_start_evidence(
                       s.guard_id, s.work_date - (s.duty_streak_days)::int,
                       s.detachment_id)
           end as streak_start_evidence
    from public.v_dtr_consecutive_streaks s
    where (p_guard_id is null or s.guard_id = p_guard_id)
      and (p_detachment_ids is null or s.detachment_id = any(p_detachment_ids))
      and (p_start is null or s.work_date >= p_start)
      and (p_end   is null or s.work_date <= p_end);
end;
$$;

DROP FUNCTION IF EXISTS public.get_current_duty_streaks(uuid[], uuid, int, date, boolean);

CREATE FUNCTION public.get_current_duty_streaks(
  p_detachment_ids uuid[]  default null,
  p_guard_id       uuid    default null,
  p_min_streak     int     default null,
  p_since          date    default null,
  p_bounded_only   boolean default null,
  -- Restrict to these streak-start verdicts. The Guard Fatigue alarm passes
  -- ARRAY['rested','filing_gap']: act on what is proven AND on what is a
  -- missed filing at a live site, stay silent only where nothing is knowable.
  p_evidence_in    text[]  default null
) returns table (
  guard_id              uuid,
  detachment_id         uuid,
  latest_work_date      date,
  current_duty_streak   bigint,
  shift                 text,
  streak_bounded        boolean,
  streak_start_evidence text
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
           d.current_duty_streak, d.shift, d.streak_bounded, d.streak_start_evidence
    from public.v_dtr_duty_streak_current d
    where (p_detachment_ids is null or d.detachment_id = any(p_detachment_ids))
      and (p_guard_id     is null or d.guard_id = p_guard_id)
      and (p_min_streak   is null or d.current_duty_streak >= p_min_streak)
      and (p_since        is null or d.latest_work_date >= p_since)
      and (p_bounded_only is null or d.streak_bounded = p_bounded_only)
      and (p_evidence_in  is null or d.streak_start_evidence = any(p_evidence_in));
end;
$$;

COMMENT ON FUNCTION public.get_current_duty_streaks(uuid[], uuid, int, date, boolean, text[]) IS
  'Current consecutive-duty streak per guard, gated by is_active_user(). streak_start_evidence is ''rested'' / ''filing_gap'' / ''unknown'' (see duty_streak_start_evidence). Filter with p_evidence_in — alarms want ARRAY[''rested'',''filing_gap'']; published metrics want ''rested'' alone (or the equivalent p_bounded_only => true). Both null = every row.';

revoke all on function public.get_consecutive_streaks(uuid, uuid[], date, date) from public, anon;
revoke all on function public.get_current_duty_streaks(uuid[], uuid, int, date, boolean, text[]) from public, anon;
grant execute on function public.get_consecutive_streaks(uuid, uuid[], date, date) to authenticated, service_role;
grant execute on function public.get_current_duty_streaks(uuid[], uuid, int, date, boolean, text[]) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 6. non_compliance_load — carry the verdict through
-- ---------------------------------------------------------------------------
-- Rewritten from the live pg_get_functiondef (2026-08-18) so the four
-- non-streak subqueries survive verbatim. Still filters NOTHING: the SA report
-- shows every row and the app words each one honestly.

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
        'streak_bounded', streak_bounded, 'streak_start_evidence', streak_start_evidence))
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
        'streak_bounded', streak_bounded, 'streak_start_evidence', streak_start_evidence))
      FROM public.get_current_duty_streaks(p_detachment_ids, null, 5, null, null, null)
      WHERE current_duty_streak IN (5, 6)
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.non_compliance_load(uuid[], date, date, text) from public, anon;
grant execute on function public.non_compliance_load(uuid[], date, date, text) to authenticated, service_role;
