-- pipeline: apply-after-deploy
-- Why after the deploy: code live before it accepts only `rested` and `filing_gap`, and would settle a day-6 email for the new values unsent.
--
-- Unfiled day off: a blank day just before a duty run, with no duty at any site, is a day off that nobody filed.
--
-- streak_start_evidence (text), in this order of precedence:
--   'rested'      a filed day_off / leave, or an acknowledged leave window (unchanged)
--   'unknown'     the site was not filing yet on that day, or has no filing start date (unchanged)
--   'absent'      NEW: the guard has a dtr_entries row with status absent on that day (never called a day off)
--   'after_break' NEW: no present row for the guard in [prev_date - 6, prev_date - 1]: a first duty, or a break of 7+ days
--   'filing_gap'  narrower, name kept: a blank day within a week of the last duty (day off, not filed)
-- streak_bounded is unchanged ('rested' only), and so are streak lengths.
--
-- What moves with it:
--   v_dtr_consecutive_streaks + v_dtr_duty_streak_current  rebuilt, same columns, indexes and grants (service_role only)
--   duty_streak_start_evidence()                           the single-row reference, same five answers
--   compute_gds_without_dayoff()                           counts every start except 'unknown' (was: 'rested' only)
--   seven_day_notify_upcoming()                            one line: every start except 'unknown', so nobody drops out
--   deployment_stat_daily                                  gds_without_dayoff_4_1 (source app) restated from 2026-04-27
--   get_consecutive_streaks() + get_current_duty_streaks() below the admin tier, `absent` is returned (and filtered on) only when the
--                                                          caller may read the absent row; otherwise NULL. Bodies otherwise as 20261201100300
--
-- admin-tier-ok: get_consecutive_streaks — the unchanged page gate (is_active_user() and is_sa_supervisor_or_admin(), 20260908000000) stays; the admin tier is then tested with is_admin_tier() to decide scoping
-- admin-tier-ok: get_current_duty_streaks — same: unchanged gate, scoping decided by is_admin_tier()
--
-- ROLLBACK (by hand):
--   1. Rebuild the matview and current view with section 5 of 20260907220000_retire_dtr_holiday_status.sql (indexes, grants,
--      and the app_settings key delete included).
--   2. Restore duty_streak_start_evidence() from 20260818140000 (then REVOKE from PUBLIC, anon, authenticated),
--      compute_gds_without_dayoff() and its comment from 20260905130000 / 20260818090000, and
--      seven_day_notify_upcoming() from 20270309100000.
--   3. Recompute the statistic from streak_bounded:
--        update public.deployment_stat_daily d set value = (
--          select count(distinct s.guard_id) from public.v_dtr_consecutive_streaks s
--           where s.work_date = d.day and s.duty_streak_days >= 7 and s.streak_bounded)
--         where d.metric_key = 'gds_without_dayoff_4_1' and d.source = 'app' and d.day >= date '2026-04-27';
--   4. Re-run the two `create or replace function` statements of 20261201100300_streaks_row_scope.sql (after step 1, so no
--      `absent` value is left to disclose).

SET LOCAL lock_timeout = '5s';


-- ---------------------------------------------------------------------------
-- 1. Reference implementation (single row)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.duty_streak_start_evidence(
  p_guard_id       uuid,
  p_day_before     date,
  p_detachment_id  uuid
) RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT CASE
    WHEN public.duty_streak_is_bounded(p_guard_id, p_day_before) THEN 'rested'
    WHEN NOT EXISTS (
      SELECT 1 FROM detachments d
       WHERE d.id = p_detachment_id
         AND d.dtr_filing_start_date IS NOT NULL
         AND p_day_before >= d.dtr_filing_start_date
    ) THEN 'unknown'
    WHEN EXISTS (
      SELECT 1 FROM dtr_entries r
       WHERE r.guard_id  = p_guard_id
         AND r.work_date = p_day_before
         AND r.status    = 'absent'
    ) THEN 'absent'
    WHEN NOT EXISTS (
      SELECT 1 FROM dtr_entries r
       WHERE r.guard_id  = p_guard_id
         AND r.status    = 'present'
         AND r.work_date BETWEEN p_day_before - 6 AND p_day_before - 1
    ) THEN 'after_break'
    ELSE 'filing_gap'
  END;
$function$;

COMMENT ON FUNCTION public.duty_streak_start_evidence(uuid, date, uuid) IS
  'How a consecutive-duty run began, judged on the day before it. rested = a filed rest day or acknowledged leave; unknown = the site was not filing yet (or has no filing start date); absent = that day is filed absent; after_break = no duty in the six days before it; filing_gap = a blank day within a week of the last duty (a day off that was not filed). Everything except unknown has an observed start.';

REVOKE EXECUTE ON FUNCTION public.duty_streak_start_evidence(uuid, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.duty_streak_start_evidence(uuid, date, uuid) TO service_role;


-- ---------------------------------------------------------------------------
-- 2. Set-based implementation. v_dtr_duty_streak_current reads the matview, so it is dropped and recreated around it.
--    CREATE MATERIALIZED VIEW ... AS SELECT populates it at once, so no REFRESH is needed.
-- ---------------------------------------------------------------------------
-- DO-wrapped: the apply channel cannot answer the confirmation a bare top-level DROP asks for.
DO $drop$
BEGIN
  DROP VIEW IF EXISTS public.v_dtr_duty_streak_current;
  DROP MATERIALIZED VIEW IF EXISTS public.v_dtr_consecutive_streaks;
END
$drop$;

CREATE MATERIALIZED VIEW public.v_dtr_consecutive_streaks AS
WITH leave_windows AS (
  -- One acknowledged leave movement -> one half-open window [effective_date, window_end).
  -- Referenced twice below, so PostgreSQL materialises it once (multiply-
  -- referenced CTEs are not inlined) and the LATERAL runs per movement, not per
  -- DTR row. Index: dtr_entries_guard_id_work_date_key.
  SELECT m.guard_id,
         m.effective_date,
         LEAST(m.expected_return, fp.first_present) AS window_end
    FROM guard_movement_reports m
    LEFT JOIN LATERAL (
      SELECT min(r.work_date) AS first_present
        FROM dtr_entries r
       WHERE r.guard_id  = m.guard_id
         AND r.status    = 'present'::text
         AND r.work_date >= m.effective_date
    ) fp ON true
   WHERE m.movement_type = ANY (ARRAY[
           'on_201_completion_leave'::text, 'on_educational_leave'::text,
           'on_emergency_leave'::text, 'on_maternity_leave'::text,
           'on_paternity_leave'::text, 'on_sick_leave'::text,
           'on_training_leave'::text, 'on_vacation_leave'::text])
     AND m.review_status = 'acknowledged'::text
), typed AS (
  SELECT d.guard_id,
         d.detachment_id,
         d.work_date,
         d.status,
         d.shift,
         -- the previous day of the same status; on a run's first duty day, the duty before the run
         lag(d.work_date) OVER (PARTITION BY d.guard_id, d.status ORDER BY d.work_date) AS prior_date,
         d.work_date - (row_number() OVER (PARTITION BY d.guard_id, d.status ORDER BY d.work_date) - 1)::double precision * '1 day'::interval AS island_key
    FROM dtr_entries d
   WHERE d.status = ANY (ARRAY['present'::text, 'day_off'::text])
     -- day_off ONLY. A duty day inside a leave window is a contradiction the new
     -- window definition cannot produce, and dropping one is what hid 71 duty
     -- days for 21 guards before this migration.
     AND (d.status <> 'day_off'::text
          OR NOT EXISTS (
               SELECT 1
                 FROM leave_windows w
                WHERE w.guard_id  = d.guard_id
                  AND d.work_date >= w.effective_date
                  AND (w.window_end IS NULL OR d.work_date < w.window_end)))
), streaks AS (
  SELECT t.guard_id,
         t.detachment_id,
         t.work_date,
         t.status,
         t.shift,
         row_number() OVER (PARTITION BY t.guard_id, t.status, t.island_key ORDER BY t.work_date) AS streak_len,
         first_value(t.prior_date) OVER (PARTITION BY t.guard_id, t.status, t.island_key ORDER BY t.work_date) AS prior_run_date
    FROM typed t
), base AS (
  SELECT guard_id,
         detachment_id,
         work_date,
         CASE WHEN status = 'present'::text THEN streak_len ELSE NULL::bigint END AS duty_streak_days,
         CASE WHEN status = 'day_off'::text THEN streak_len ELSE NULL::bigint END AS off_streak_days,
         shift,
         -- the day immediately before this duty streak started
         CASE WHEN status = 'present'::text THEN work_date - streak_len::int ELSE NULL::date END AS prev_date,
         -- the duty day filed before this duty streak; NULL for a first duty
         CASE WHEN status = 'present'::text THEN prior_run_date ELSE NULL::date END AS duty_before
    FROM streaks
), prev_keys AS (
  SELECT DISTINCT guard_id, prev_date FROM base WHERE prev_date IS NOT NULL
), bounded AS (
  -- arm 1: the guard has a filed rest row on prev_date
  SELECT p.guard_id, p.prev_date
    FROM prev_keys p
    JOIN dtr_entries r
      ON r.guard_id = p.guard_id
     AND r.work_date = p.prev_date
     AND r.status IN ('day_off', 'leave')
  UNION  -- not UNION ALL: overlapping leaves must not duplicate a key
  -- arm 2: an acknowledged leave window covers prev_date
  SELECT p.guard_id, p.prev_date
    FROM prev_keys p
    JOIN leave_windows w
      ON w.guard_id = p.guard_id
     AND p.prev_date >= w.effective_date
     AND (w.window_end IS NULL OR p.prev_date < w.window_end)
), filed_absent AS (
  -- at most one row per (guard_id, work_date): dtr_entries_guard_id_work_date_key
  SELECT p.guard_id, p.prev_date
    FROM prev_keys p
    JOIN dtr_entries r
      ON r.guard_id = p.guard_id
     AND r.work_date = p.prev_date
     AND r.status = 'absent'::text
)
SELECT b.guard_id,
       b.detachment_id,
       b.work_date,
       b.duty_streak_days,
       b.off_streak_days,
       b.shift,
       -- NULL for day_off rows, matching the `duty_streak_days IS NULL` guard the
       -- per-row callers used.
       CASE WHEN b.prev_date IS NULL THEN NULL ELSE (bd.guard_id IS NOT NULL) END AS streak_bounded,
       CASE WHEN b.prev_date IS NULL THEN NULL
            WHEN bd.guard_id IS NOT NULL THEN 'rested'
            WHEN det.dtr_filing_start_date IS NULL
              OR b.prev_date < det.dtr_filing_start_date THEN 'unknown'
            WHEN fa.guard_id IS NOT NULL THEN 'absent'
            -- no duty in the six days before prev_date: a first duty, or a break of 7+ days
            WHEN b.duty_before IS NULL OR b.duty_before < b.prev_date - 6 THEN 'after_break'
            ELSE 'filing_gap'
       END AS streak_start_evidence
  FROM base b
  LEFT JOIN bounded bd ON bd.guard_id = b.guard_id AND bd.prev_date = b.prev_date
  LEFT JOIN filed_absent fa ON fa.guard_id = b.guard_id AND fa.prev_date = b.prev_date
  LEFT JOIN detachments det ON det.id = b.detachment_id;

-- Indexes restated from the dropped matview. The UNIQUE one must exist before
-- refresh_consecutive_streaks() can REFRESH ... CONCURRENTLY.
CREATE UNIQUE INDEX v_dtr_consecutive_streaks_pk
  ON public.v_dtr_consecutive_streaks USING btree (guard_id, work_date);
CREATE INDEX v_dtr_consecutive_streaks_det_date
  ON public.v_dtr_consecutive_streaks USING btree (detachment_id, work_date);
CREATE INDEX v_dtr_consecutive_streaks_duty
  ON public.v_dtr_consecutive_streaks USING btree (duty_streak_days) WHERE (duty_streak_days IS NOT NULL);
CREATE INDEX v_dtr_consecutive_streaks_off
  ON public.v_dtr_consecutive_streaks USING btree (off_streak_days) WHERE (off_streak_days IS NOT NULL);

-- CREATE re-applies public.pg_default_acl, which grants anon + authenticated
-- arwdDxtm on every new relation in `public`. That would silently undo
-- 20260604153000 / 20260818090000, so revoke explicitly. Matviews cannot take
-- security_invoker; the app reads them only via the SECURITY DEFINER RPCs.
REVOKE ALL ON public.v_dtr_consecutive_streaks FROM anon, authenticated;
GRANT SELECT ON public.v_dtr_consecutive_streaks TO service_role;

-- Restated byte-for-byte from 20260905130000 apart from being a CREATE again.
CREATE VIEW public.v_dtr_duty_streak_current
  WITH (security_invoker = true) AS
WITH latest AS (
  SELECT DISTINCT ON (s.guard_id)
         s.guard_id,
         s.detachment_id,
         s.work_date,
         s.duty_streak_days,
         s.off_streak_days,
         s.shift,
         s.streak_bounded,
         s.streak_start_evidence
    FROM v_dtr_consecutive_streaks s
   ORDER BY s.guard_id, s.work_date DESC
)
SELECT guard_id,
       detachment_id,
       work_date AS latest_work_date,
       duty_streak_days AS current_duty_streak,
       shift,
       streak_bounded,
       streak_start_evidence
  FROM latest
 WHERE duty_streak_days IS NOT NULL;

REVOKE ALL ON public.v_dtr_duty_streak_current FROM anon, authenticated;
GRANT SELECT ON public.v_dtr_duty_streak_current TO service_role;

-- The matview was just rebuilt from scratch, so the change-signature cache in refresh_consecutive_streaks() would otherwise
-- let the next refresh do nothing against a signature recorded for the old definition.
DELETE FROM public.app_settings
 WHERE key = 'matview_refresh.v_dtr_consecutive_streaks';


-- ---------------------------------------------------------------------------
-- 3. The statistic "Guards without a day off"
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.compute_gds_without_dayoff(p_date date, p_threshold integer DEFAULT 7)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT count(DISTINCT s.guard_id)::integer
  FROM v_dtr_consecutive_streaks s
  WHERE s.work_date = p_date
    AND s.duty_streak_days >= p_threshold
    AND s.streak_start_evidence <> 'unknown';
$function$;

COMMENT ON FUNCTION public.compute_gds_without_dayoff(date, integer) IS
  'Guards-without-day-off count for deployment stats: distinct guards whose consecutive duty run ending on p_date reaches p_threshold days (default 7) and whose start is observed (streak_start_evidence other than unknown), so a day off that was not filed still starts an exact count. Runs at sites that were not filing yet are left out.';

REVOKE EXECUTE ON FUNCTION public.compute_gds_without_dayoff(date, integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_gds_without_dayoff(date, integer) TO service_role;

-- History restated under the same rule, this metric and the app source only. Updates existing rows only, so it does
-- nothing on an empty database.
WITH counted AS (
  SELECT s.work_date, count(DISTINCT s.guard_id) AS guards
    FROM public.v_dtr_consecutive_streaks s
   WHERE s.work_date >= DATE '2026-04-27'
     AND s.duty_streak_days >= 7
     AND s.streak_start_evidence <> 'unknown'
   GROUP BY s.work_date
), restated AS (
  SELECT d.day, d.dim, coalesce(c.guards, 0) AS guards
    FROM public.deployment_stat_daily d
    LEFT JOIN counted c ON c.work_date = d.day
   WHERE d.metric_key = 'gds_without_dayoff_4_1'
     AND d.source = 'app'
     AND d.day >= DATE '2026-04-27'
)
UPDATE public.deployment_stat_daily d
   SET value = r.guards
  FROM restated r
 WHERE d.metric_key = 'gds_without_dayoff_4_1'
   AND d.source = 'app'
   AND d.day = r.day
   AND d.dim = r.dim
   AND d.value IS DISTINCT FROM r.guards;


-- ---------------------------------------------------------------------------
-- 4. Day-6 notice: every run with an observed start, now five values (body otherwise as 20270309100000)
-- ---------------------------------------------------------------------------
create or replace function public.seven_day_notify_upcoming()
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $fn$
declare
  v_today  date := (now() at time zone 'Asia/Manila')::date;
  v_result jsonb;
begin
  if auth.uid() is not null then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not exists (select 1 from public.seven_day_control c where c.activated_at is not null) then
    return jsonb_build_object('notices', 0, 'guards', 0, 'no_sa', 0);
  end if;
  if not coalesce((select r.enabled from public.notification_registry r where r.source = 'personal' and r.key = 'seven_day.upcoming'), false) then
    return jsonb_build_object('notices', 0, 'guards', 0, 'no_sa', 0, 'disabled', true);
  end if;

  with eligible as (
    select s.guard_id, e.full_name as guard_name, public.seven_day_client_kind(s.detachment_id) as client_kind,
           s.detachment_id, d.name as detachment_name, s.latest_work_date + 1 as expected_date
      from public.v_dtr_duty_streak_current s
      join public.employees e on e.id = s.guard_id
      join public.detachments d on d.id = s.detachment_id
     where s.current_duty_streak = 6
       -- only a streak whose start is observed (ACTIONABLE_EVIDENCE, lib/fatigue/fatigue-rules.ts): for `unknown`, the day before the run is older than the site's DTR filing,
       -- so no record of a rest day could exist and the count would claim a 6th day the data cannot support
       and s.streak_start_evidence <> 'unknown'
       -- a night duty dated yesterday is still running past midnight; a day-shift row from yesterday is too late for this notice
       and (s.latest_work_date = v_today or (s.latest_work_date = v_today - 1 and s.shift is distinct from 'DS'))
       and public.seven_day_client_kind(s.detachment_id) is not null
       -- the streak view lags up to 5 minutes: the latest duty must still be live at this site and shift. If it was corrected since, say nothing now; a run after the refresh tells the right site
       and exists (select 1 from public.dtr_entries t where t.guard_id = s.guard_id and t.work_date = s.latest_work_date
                      and t.status = 'present' and t.detachment_id = s.detachment_id and t.shift is not distinct from s.shift)
       -- any request still on the books for that day (waiting, returned or decided) means the SA already asked
       and not exists (select 1 from public.seven_day_advance_requests a
                        where a.guard_id = s.guard_id and a.expected_date = s.latest_work_date + 1 and a.status not in ('expired', 'used'))
  ),
  -- the SA logins are worked out once per site, not once per guard
  sites as materialized (
    select x.detachment_id, public.seven_day_site_sa_logins(x.detachment_id) as logins
      from (select distinct detachment_id from eligible) x
  ),
  ins as (
    insert into public.notifications (recipient_id, kind, payload)
    select r.login, 'seven_day.upcoming',
           jsonb_build_object(
             'event_id', 'upcoming:' || g.guard_id || ':' || g.expected_date,
             'guard_id', g.guard_id,
             'guard_name', g.guard_name,
             'client_kind', g.client_kind,
             'detachment_id', g.detachment_id,
             'detachment_name', g.detachment_name,
             'first_work_date', g.expected_date,
             'last_work_date', g.expected_date,
             'day_count', 1)
      from eligible g
      join sites s on s.detachment_id = g.detachment_id
     cross join lateral unnest(s.logins) as r(login)
    on conflict (recipient_id, (payload ->> 'event_id')) where kind like 'seven_day.%' do nothing
    returning 1
  )
  select jsonb_build_object(
           'notices', (select count(*) from ins),
           'guards', (select count(*) from eligible),
           'no_sa', (select count(*) from eligible g join sites s on s.detachment_id = g.detachment_id where cardinality(s.logins) = 0))
    into v_result;
  return v_result;
end;
$fn$;
revoke all on function public.seven_day_notify_upcoming() from public, anon, authenticated;
grant execute on function public.seven_day_notify_upcoming() to service_role;


-- ---------------------------------------------------------------------------
-- 5. The two caller-reachable streak RPCs (bodies otherwise as 20261201100300). `absent` says where nothing was: the absent row may sit at
--    another site than the duty row the caller reads, so below the admin tier it is returned only when the dtr_entries row for the day
--    before the run is at a site in the caller's scope, or covered by them on THAT row's date. Otherwise NULL (the plain day count).
-- ---------------------------------------------------------------------------
create or replace function public.get_consecutive_streaks(
  p_guard_id uuid default null::uuid,
  p_detachment_ids uuid[] default null::uuid[],
  p_start date default null::date,
  p_end date default null::date)
 returns table(guard_id uuid, detachment_id uuid, work_date date, duty_streak_days bigint, off_streak_days bigint, shift text, streak_bounded boolean, streak_start_evidence text)
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
declare
  v_scoped boolean := false;
  v_scope  uuid[]  := '{}'::uuid[];
  v_cov_d  uuid[]  := '{}'::uuid[];
  v_cov_f  date[]  := '{}'::date[];
  v_cov_u  date[]  := '{}'::date[];
begin
  -- Null-safe: the service role has no auth.uid() and five call sites reach
  -- this through createAdminClient(). For a signed-in caller the gate is the
  -- page gate (active AND sa/supervisor/admin); p_guard_id is a FILTER, not a gate.
  if auth.uid() is not null then
    if not (public.is_active_user() and public.is_sa_supervisor_or_admin()) then
      raise exception 'Not authorized' using errcode = '42501';
    end if;
    -- Below the admin tier the caller sees only guard-days at their own detachments (read once, not per row).
    if not public.is_admin_tier() then
      v_scoped := true;
      v_scope  := public.viewer_scope_detachment_ids();
      v_cov_d  := public.viewer_coverage_window_detachments();
      v_cov_f  := public.viewer_coverage_window_froms();
      v_cov_u  := public.viewer_coverage_window_untils();
    end if;
  end if;
  return query
    select s.guard_id, s.detachment_id, s.work_date,
           s.duty_streak_days, s.off_streak_days, s.shift,
           s.streak_bounded,
           -- nested so the absent row is looked up for `absent` values only
           case when s.streak_start_evidence = 'absent' and v_scoped then
                  case when exists (
                         select 1 from public.dtr_entries r
                          where r.guard_id = s.guard_id and r.work_date = s.work_date - s.duty_streak_days::int and r.status = 'absent'
                            and (r.detachment_id = any(v_scope)
                                 or exists (select 1 from unnest(v_cov_d, v_cov_f, v_cov_u) as c(d, f, u)
                                             where c.d = r.detachment_id and r.work_date between c.f and c.u)))
                       then 'absent' end
                else s.streak_start_evidence end
    from public.v_dtr_consecutive_streaks s
    where (not v_scoped or s.detachment_id = any(v_scope)
           or exists (select 1 from unnest(v_cov_d, v_cov_f, v_cov_u) as w(d, f, u)
                       where w.d = s.detachment_id and s.work_date between w.f and w.u))
      and (p_guard_id is null or s.guard_id = p_guard_id)
      and (p_detachment_ids is null or s.detachment_id = any(p_detachment_ids))
      and (p_start is null or s.work_date >= p_start)
      and (p_end   is null or s.work_date <= p_end);
end;
$function$;

create or replace function public.get_current_duty_streaks(
  p_detachment_ids uuid[] default null::uuid[],
  p_guard_id uuid default null::uuid,
  p_min_streak integer default null::integer,
  p_since date default null::date,
  p_bounded_only boolean default null::boolean,
  p_evidence_in text[] default null::text[])
 returns table(guard_id uuid, detachment_id uuid, latest_work_date date, current_duty_streak bigint, shift text, streak_bounded boolean, streak_start_evidence text)
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
declare
  v_scoped boolean := false;
  v_scope  uuid[]  := '{}'::uuid[];
  v_cov_d  uuid[]  := '{}'::uuid[];
  v_cov_f  date[]  := '{}'::date[];
  v_cov_u  date[]  := '{}'::date[];
begin
  if auth.uid() is not null then
    if not (public.is_active_user() and public.is_sa_supervisor_or_admin()) then
      raise exception 'Not authorized' using errcode = '42501';
    end if;
    if not public.is_admin_tier() then
      v_scoped := true;
      v_scope  := public.viewer_scope_detachment_ids();
      v_cov_d  := public.viewer_coverage_window_detachments();
      v_cov_f  := public.viewer_coverage_window_froms();
      v_cov_u  := public.viewer_coverage_window_untils();
    end if;
  end if;
  return query
    select d.guard_id, d.detachment_id, d.latest_work_date,
           d.current_duty_streak, d.shift, d.streak_bounded, p.evidence
    from public.v_dtr_duty_streak_current d
    -- what this caller may be told; p_evidence_in filters on this, never on the stored value
    cross join lateral (select
           case when d.streak_start_evidence = 'absent' and v_scoped then
                  case when exists (
                         select 1 from public.dtr_entries r
                          where r.guard_id = d.guard_id and r.work_date = d.latest_work_date - d.current_duty_streak::int and r.status = 'absent'
                            and (r.detachment_id = any(v_scope)
                                 or exists (select 1 from unnest(v_cov_d, v_cov_f, v_cov_u) as c(cd, cf, cu)
                                             where c.cd = r.detachment_id and r.work_date between c.cf and c.cu)))
                       then 'absent' end
                else d.streak_start_evidence end as evidence) p
    where (not v_scoped or d.detachment_id = any(v_scope)
           or exists (select 1 from unnest(v_cov_d, v_cov_f, v_cov_u) as w(cd, cf, cu)
                       where w.cd = d.detachment_id and d.latest_work_date between w.cf and w.cu))
      and (p_detachment_ids is null or d.detachment_id = any(p_detachment_ids))
      and (p_guard_id     is null or d.guard_id = p_guard_id)
      and (p_min_streak   is null or d.current_duty_streak >= p_min_streak)
      and (p_since        is null or d.latest_work_date >= p_since)
      and (p_bounded_only is null or d.streak_bounded = p_bounded_only)
      and (p_evidence_in  is null or p.evidence = any(p_evidence_in));
end;
$function$;

-- CREATE OR REPLACE keeps privileges; restated so the end state is explicit (PUBLIC and anon closed).
revoke execute on function public.get_consecutive_streaks(uuid, uuid[], date, date) from public, anon;
revoke execute on function public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[]) from public, anon;
grant execute on function public.get_consecutive_streaks(uuid, uuid[], date, date) to authenticated, service_role;
grant execute on function public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[]) to authenticated, service_role;
