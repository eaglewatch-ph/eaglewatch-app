-- 20261121100000_historical_served_stores.sql
-- Historical reports keep showing a store that has been closed (auto-close follow-ups, PR 2a;
-- docs/superpowers/plans/2026-11-11-auto-close-followups.md, "Shared SQL helpers (2a)" and T1 Step 0).
--
-- A closed store has `status = 'terminated'` and `end_date` = its inclusive last day served. Reports that judge a PAST day used to drop
-- the store entirely (`status IN ('operational','single_post')`, `status <> 'terminated'`). They now ask the store whether it was served
-- ON THAT DAY. Nothing here changes when a store closes (PR 1's holds are untouched) and stores that are active now keep today's
-- behaviour: no report changes for them.
--
-- ONE business-day rule. Every date is a PHT calendar date computed with an explicit zone, never a session cast:
--   * a history row's day   = public.pht_date_of(changed_at)
--   * end_date, closures    = already PHT dates
--   * a DTR row's day       = dtr_entries.work_date (already the business day)
--   * a SOUND-OFF row's day = public.soundoff_work_date(guard_id, type, submitted_at) (20260702190000: Start / Day-off = its PHT date,
--                             End = the PHT date of the Start it closes, orphan End = its own PHT date; Asia/Manila explicit).
--
-- 1. public.detachment_served_on(id, status, end_date, date) boolean   SECURITY INVOKER, STABLE.
--      active status        -> true (today's behaviour, unchanged)
--      'terminated'         -> end_date IS NOT NULL AND date <= end_date AND date is outside every detachment_closures interval
--                              (the genuine closed periods of a reopened store; a "mistake" reactivation writes no interval).
--                              A terminated store with no end_date (legacy) is not placed in time and is never served.
--    detachment_closures is readable by every active user, so a session caller (a DAR RPC) can evaluate it.
-- 2. public.detachment_status_on(id, date) text                         SECURITY INVOKER, STABLE, service_role ONLY.
--      The single-post CLASSIFICATION on a served day: 'operational' | 'single_post' | 'active' (served, kind unknown: a legacy dated
--      terminated store with no history) | NULL (did not exist, not served, or not placeable). It does NOT use "the latest history row
--      before D": termination, correction and mistake-reversal rows are ignored. Service on D is decided by detachment_served_on (the
--      current end_date, so a date-only correction is honoured, and genuine closure intervals are honoured); the kind is the status the
--      store was IN whenever it was active: E = the latest history row with new_status IN ('operational','single_post') dated <= D.
--      Flip-day granularity: on the day of a flip the later status wins. History is admin-read only; service_role (BYPASSRLS) is the
--      only caller, so INVOKER is enough and nothing is exposed to sessions.
-- 3. Date-aware: dar_dashboard_metrics, dar_days_without_core (in_scope_raw only; the p_detachment_ids IS NULL cohort filter keeps the
--    sweeper's own status filter), prescribed_hours_matrix, v_single_post_dtr, v_single_post_soundoffs. Each body below is the latest
--    definition restated verbatim except for the date-aware eligibility; every SET, grant, signature and column order is carried.
--    v_single_post_soundoffs.work_date changes from the session-dependent `submitted_at::date` to soundoff_work_date(...) (same column
--    name and type): a deliberate correction, aligned with how the DTR side is already derived (lib/manhour/single-post-recon.ts keys
--    both by guard|work_date).
-- No change (present-tense by decision, pinned by supabase/tests/historical_served_stores.test.sql): compute_dar_roster_snapshot
-- (nightly snapshot; p_date is only the snapshot key, the cohort and counts are live), snapshot_kpis_for_date / _today (live columns),
-- dar_not_filed_digest(_v2) and cron_dar_check_deadlines (yesterday / current sweep window, null cohort), compute_demand_snapshot.

-- ---- 1. detachment_served_on --------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.detachment_served_on(p_id uuid, p_status text, p_end_date date, p_date date)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN p_status IN ('operational', 'single_post') THEN true
    WHEN p_status = 'terminated' THEN
      p_end_date IS NOT NULL
      AND p_date IS NOT NULL
      AND p_date <= p_end_date
      AND NOT EXISTS (SELECT 1 FROM public.detachment_closures c
                       WHERE c.detachment_id = p_id
                         AND p_date BETWEEN c.closed_from AND c.closed_to)
    ELSE false
  END
$$;

COMMENT ON FUNCTION public.detachment_served_on(uuid, text, date, date) IS
  'Was the store served on a PHT date? Active status: yes. Terminated: only with an end_date, on or before it, and outside every '
  'detachment_closures interval. Undated terminated stores are never served. SECURITY INVOKER (reads detachment_closures, which every '
  'active user may read). Migration 20261121100000.';

REVOKE ALL ON FUNCTION public.detachment_served_on(uuid, text, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.detachment_served_on(uuid, text, date, date) TO authenticated, service_role;

-- ---- 2. detachment_status_on (service_role only) --------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.detachment_status_on(p_id uuid, p_date date)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status    text;
  v_end       date;
  v_kind      text;
  v_has_hist  boolean;
  v_first_old text;
BEGIN
  SELECT d.status, d.end_date INTO v_status, v_end FROM public.detachments d WHERE d.id = p_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  -- Service on the day is decided by the one shared rule (current end_date + genuine closure intervals).
  IF NOT public.detachment_served_on(p_id, v_status, v_end, p_date) THEN
    RETURN NULL;
  END IF;

  -- The kind: the latest row that put the store INTO an active status on or before the day (INSERT rows, flips, reopen, undo and
  -- mistake-reversal rows all qualify; termination and correction rows never do).
  SELECT h.new_status INTO v_kind
    FROM public.detachment_status_history h
   WHERE h.detachment_id = p_id
     AND h.new_status IN ('operational', 'single_post')
     AND public.pht_date_of(h.changed_at) <= p_date
   ORDER BY h.changed_at DESC, h.id DESC
   LIMIT 1;
  IF v_kind IS NOT NULL THEN
    RETURN v_kind;
  END IF;

  -- No such row. If history exists, the earliest row's old_status tells what the store was before its first change; NULL there means
  -- the store was created after the day (or terminated before its first active row).
  SELECT true, h.old_status INTO v_has_hist, v_first_old
    FROM public.detachment_status_history h
   WHERE h.detachment_id = p_id
   ORDER BY h.changed_at, h.id
   LIMIT 1;
  IF COALESCE(v_has_hist, false) THEN
    IF v_first_old IN ('operational', 'single_post') THEN
      RETURN v_first_old;
    END IF;
    RETURN NULL;
  END IF;

  -- No history at all (stores older than the 2026-10-07 history table): the current status if active, else served-but-unknown.
  IF v_status IN ('operational', 'single_post') THEN
    RETURN v_status;
  END IF;
  RETURN 'active';
END
$$;

COMMENT ON FUNCTION public.detachment_status_on(uuid, date) IS
  'Single-post classification of a served day: operational | single_post | active (served, kind unknown) | NULL (not served / did not '
  'exist). Reads detachment_status_history (admin-read only), so service_role is the only caller: sessions get 42501. Migration 20261121100000.';

REVOKE ALL ON FUNCTION public.detachment_status_on(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.detachment_status_on(uuid, date) TO service_role;

-- ---- 3a. dar_dashboard_metrics (20261020100100): eligibility per day of the series ----------------------------------------------------
CREATE OR REPLACE FUNCTION public.dar_dashboard_metrics(
  p_date_from date,
  p_date_to date,
  p_det_ids uuid[]
) RETURNS TABLE (
  detachment_id uuid,
  days_with_mismatch int,
  on_time_submissions int,
  total_eligible_days int,
  completion_pct numeric
) LANGUAGE plpgsql STABLE
  SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH date_series AS (
    SELECT generate_series(p_date_from, p_date_to, interval '1 day')::date AS work_date
  ),
  eligible AS (
    SELECT
      d.id AS detachment_id,
      ds.work_date
    FROM public.detachments d
    CROSS JOIN date_series ds
    WHERE d.id = ANY(p_det_ids)
      AND d.is_dar_enabled = true
      AND (d.dar_enabled_at IS NULL OR ds.work_date >= (d.dar_enabled_at AT TIME ZONE 'Asia/Manila')::date)
      AND public.detachment_served_on(d.id, d.status, d.end_date, ds.work_date)
  ),
  per_day AS (
    SELECT
      e.detachment_id,
      e.work_date,
      EXISTS (
        SELECT 1 FROM public.dar_entries de
        WHERE de.detachment_id = e.detachment_id
          AND de.work_date = e.work_date
          AND de.draft_or_submitted IN ('submitted','amended')
      ) AS submitted,
      EXISTS (
        SELECT 1 FROM public.dar_entries de
        WHERE de.detachment_id = e.detachment_id
          AND de.work_date = e.work_date
          AND de.draft_or_submitted IN ('submitted','amended')
          AND de.is_late = false
      ) AS on_time,
      (
        EXISTS (
          SELECT 1 FROM public.dar_escalations esc
          WHERE esc.detachment_id = e.detachment_id
            AND esc.work_date = e.work_date
        )
        OR EXISTS (
          SELECT 1 FROM public.dar_entries de
          WHERE de.detachment_id = e.detachment_id
            AND de.work_date = e.work_date
            AND de.escalation_fired_at IS NOT NULL
        )
      ) AS escalated
    FROM eligible e
  )
  SELECT
    p.detachment_id,
    COUNT(*) FILTER (WHERE p.escalated AND NOT p.submitted)::int  AS days_with_mismatch,
    COUNT(*) FILTER (WHERE p.on_time)::int                         AS on_time_submissions,
    COUNT(*)::int                                                  AS total_eligible_days,
    CASE WHEN COUNT(*) = 0 THEN 0::numeric
      ELSE ROUND((COUNT(*) FILTER (WHERE p.submitted))::numeric / COUNT(*) * 100, 1)
    END AS completion_pct
  FROM per_day p
  GROUP BY p.detachment_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.dar_dashboard_metrics(date, date, uuid[]) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.dar_dashboard_metrics(date, date, uuid[]) TO authenticated, service_role;

-- ---- 3b. dar_days_without_core (20261020100000): in_scope_raw is date-aware; the NULL-cohort filter is the sweeper's own ----------------
create or replace function public.dar_days_without_core(
  p_date           date,
  p_detachment_ids uuid[],
  p_now            timestamptz
)
returns table (
  detachment_id   uuid,
  detachment_name text,
  day_state       text,
  deadline_at     timestamptz,
  anchor_date     date,
  cutoff_date     date,
  last_filed_date date,
  days_without    int,
  never_filed     boolean
)
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  with ctx as (
    select (p_now at time zone 'Asia/Manila')::date as today
  ),
  base as (
    select d.id,
           d.name,
           (d.dar_enabled_at at time zone 'Asia/Manila')::date as anchor,
           coalesce(d.dar_submit_deadline_minutes, 0) as mins,
           (d.is_dar_enabled = true
            and public.detachment_served_on(d.id, d.status, d.end_date, p_date)
            and d.dar_submit_deadline_minutes > 0) as in_scope_raw
      from public.detachments d
     where case when p_detachment_ids is null
                then d.is_dar_enabled = true
                     and d.status in ('operational', 'single_post')
                     and d.dar_submit_deadline_minutes > 0
                else d.id = any (p_detachment_ids)
           end
  ),
  gate as (
    select b.id, b.name, b.anchor, b.mins, c.today,
           coalesce(b.in_scope_raw, false) as in_scope,
           coalesce(b.in_scope_raw
                    and p_date <= c.today
                    and (b.anchor is null or p_date >= b.anchor), false) as counted,
           -- lowest date the cutoff search needs to visit (see header); finite even with no anchor
           greatest(coalesce(b.anchor, '-infinity'::date),
                    least(p_date, c.today - ceil((b.mins + 60) / 1440.0)::int - 2)) as lo
      from base b
     cross join ctx c
  ),
  calc as (
    select g.id,
           g.name,
           g.anchor,
           g.counted,
           x.deadline_at,
           f.last_filed,
           f.filed_on_date,
           pst.has_post,
           pst.first_post,
           cut.cutoff
      from gate g
     cross join lateral (
       select public.dar_deadline_ts(g.id, p_date) + interval '60 minutes' as deadline_at
     ) x
     cross join lateral (
       -- scalar max() + exists(): each is one index probe on dar_entries(detachment_id, work_date), not a scan of the history
       select (select max(e.work_date)
                 from public.dar_entries e
                where e.detachment_id = g.id
                  and e.draft_or_submitted in ('submitted', 'amended')
                  and e.work_date >= coalesce(g.anchor, '-infinity'::date)
                  and e.work_date <= p_date) as last_filed,
              exists (select 1
                        from public.dar_entries e
                       where e.detachment_id = g.id
                         and e.draft_or_submitted in ('submitted', 'amended')
                         and e.work_date = p_date) as filed_on_date
     ) f
     cross join lateral (
       select exists (select 1
                        from public.detachment_posts p
                       where p.detachment_id = g.id
                         and p.is_active
                         and (p.created_at at time zone 'Asia/Manila')::date <= p_date) as has_post,
              -- earliest post ever, active or not: the first date the site could have filed (replacement keeps history)
              (select (min(p.created_at) at time zone 'Asia/Manila')::date
                 from public.detachment_posts p
                where p.detachment_id = g.id) as first_post
     ) pst
     left join lateral (
       -- generate_series with a negative step emits newest first, so LIMIT 1 stops at the first passed date; starting at
       -- least(p_date, today) keeps a far-future p_date from building a long series
       select s.c::date as cutoff
         from generate_series(least(p_date, g.today)::timestamp, g.lo::timestamp, interval '-1 day') as s(c)
        where g.counted
          and public.dar_deadline_ts(g.id, s.c::date) + interval '60 minutes' <= p_now
        limit 1
     ) cut on true
  ),
  st as (
    select k.*,
           case
             when not k.counted then 'not_counted'
             when k.filed_on_date then 'filed'
             when not k.has_post then 'cannot_file'
             when k.deadline_at is null or p_now < k.deadline_at then 'not_yet_due'
             else 'missed'
           end as day_state
      from calc k
  )
  select s.id as detachment_id,
         s.name as detachment_name,
         s.day_state,
         s.deadline_at,
         s.anchor as anchor_date,
         s.cutoff as cutoff_date,
         s.last_filed as last_filed_date,
         case
           when s.day_state in ('not_counted', 'cannot_file') then null
           when s.cutoff is null then 0
           when s.last_filed >= s.cutoff then 0
           when s.last_filed is not null then s.cutoff - s.last_filed
           when s.anchor is not null then greatest(0, s.cutoff - greatest(s.anchor, s.first_post) + 1)
           else null
         end::int as days_without,
         (s.last_filed is null) as never_filed
    from st s;
$$;

revoke execute on function public.dar_days_without_core(date, uuid[], timestamptz)
  from public, anon, authenticated, service_role;

-- ---- 3c. prescribed_hours_matrix (20260806113000): a store is in the matrix on the dates it was served ---------------------------------
CREATE OR REPLACE FUNCTION public.prescribed_hours_matrix(p_work_date date)
RETURNS TABLE (detachment_id uuid, shift text, hours numeric)
LANGUAGE sql
STABLE
AS $$
  SELECT d.id, s.shift, h.hours
    FROM public.detachments d
   CROSS JOIN (VALUES ('DS'), ('NS')) AS s(shift)
   CROSS JOIN LATERAL (
     SELECT public.prescribed_hours_for_shift(d.id, p_work_date, s.shift) AS hours
   ) h
   WHERE public.detachment_served_on(d.id, d.status, d.end_date, p_work_date)
     AND h.hours IS NOT NULL;
$$;

COMMENT ON FUNCTION public.prescribed_hours_matrix(date) IS
  'Per-(detachment, shift) prescribed hours for every detachment served on a date (non-terminated, or terminated with the date on or before its last day served and outside any closed period). Wraps prescribed_hours_for_shift; holds no rule of its own. See docs/runbooks/extension-signals.md.';

REVOKE EXECUTE ON FUNCTION public.prescribed_hours_matrix(date) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.prescribed_hours_matrix(date) TO authenticated, service_role;

-- ---- 3d. single-post reconciliation views (20260602010000): a terminated store joins on the days it was a served single-post store -----
-- The terminated arm starts with cheap quals (end_date, the day bound) so the helpers run only for closed stores' rows.
CREATE OR REPLACE VIEW public.v_single_post_dtr
WITH (security_invoker = true) AS
SELECT
  d.id, d.guard_id, e.full_name AS guard_name,
  d.detachment_id, det.name AS detachment_name, cl.name AS client_name,
  d.work_date, d.status, d.shift, d.time_in, d.time_out,
  d.hours_worked, d.hours_rendered, d.confirmed_at,
  d.manually_edited_by, d.edit_reason_code, d.flag_type, d.source
FROM public.dtr_entries d
JOIN public.detachments det ON det.id = d.detachment_id
  AND (det.status = 'single_post'
       OR (det.status = 'terminated'
           AND det.end_date IS NOT NULL
           AND d.work_date <= det.end_date
           AND public.detachment_served_on(det.id, det.status, det.end_date, d.work_date)
           AND public.detachment_status_on(det.id, d.work_date) = 'single_post'))
LEFT JOIN public.employees e ON e.id = d.guard_id
LEFT JOIN public.clients cl ON cl.id = det.client_id;

CREATE OR REPLACE VIEW public.v_single_post_soundoffs
WITH (security_invoker = true) AS
SELECT
  s.id, s.guard_id, e.full_name AS guard_name,
  s.detachment_id, s.type, s.shift, s.hours_rendered,
  s.photo_url, s.latitude, s.longitude, s.submitted_at, s.submitted_by,
  w.wd AS work_date
FROM public.guard_soundoffs s
CROSS JOIN LATERAL (SELECT public.soundoff_work_date(s.guard_id, s.type, s.submitted_at) AS wd) w
JOIN public.detachments det ON det.id = s.detachment_id
  AND (det.status = 'single_post'
       OR (det.status = 'terminated'
           AND det.end_date IS NOT NULL
           AND w.wd <= det.end_date
           AND public.detachment_served_on(det.id, det.status, det.end_date, w.wd)
           AND public.detachment_status_on(det.id, w.wd) = 'single_post'))
LEFT JOIN public.employees e ON e.id = s.guard_id;

REVOKE ALL ON public.v_single_post_dtr FROM anon, authenticated;
REVOKE ALL ON public.v_single_post_soundoffs FROM anon, authenticated;
GRANT SELECT ON public.v_single_post_dtr TO service_role;
GRANT SELECT ON public.v_single_post_soundoffs TO service_role;

-- ---- Postcondition (accumulating, typed; no data) -----------------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  v_cols text;
BEGIN
  -- Helpers: settings, kind, grants.
  FOR r IN
    SELECT p.proname, p.prosecdef, p.provolatile, p.proconfig, p.oid
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN ('detachment_served_on', 'detachment_status_on')
  LOOP
    IF r.prosecdef THEN RAISE EXCEPTION '% must be SECURITY INVOKER', r.proname; END IF;
    IF r.provolatile <> 's' THEN RAISE EXCEPTION '% must be STABLE', r.proname; END IF;
    IF r.proconfig IS NULL OR NOT ('search_path=public, pg_temp' = ANY (r.proconfig)) THEN
      RAISE EXCEPTION '% lost its pinned search_path', r.proname;
    END IF;
    IF has_function_privilege('anon', r.oid, 'execute')
       OR NOT has_function_privilege('service_role', r.oid, 'execute') THEN
      RAISE EXCEPTION '% anon/service_role grants are wrong', r.proname;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('detachment_served_on', 'detachment_status_on')) <> 2 THEN
    RAISE EXCEPTION 'expected exactly one detachment_served_on and one detachment_status_on';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.detachment_served_on(uuid, text, date, date)', 'execute') THEN
    RAISE EXCEPTION 'detachment_served_on must be executable by authenticated (DAR RPCs run as the session)';
  END IF;
  IF has_function_privilege('authenticated', 'public.detachment_status_on(uuid, date)', 'execute') THEN
    RAISE EXCEPTION 'detachment_status_on must be service_role only';
  END IF;
  -- The sound-off business-day rule the views call must stay executable by their only reader.
  IF NOT has_function_privilege('service_role', 'public.soundoff_work_date(uuid, text, timestamptz)', 'execute') THEN
    RAISE EXCEPTION 'service_role cannot execute soundoff_work_date: v_single_post_soundoffs would fail';
  END IF;

  -- Replaced routines: still INVOKER, settings carried, grants unchanged, date-aware body.
  FOR r IN
    SELECT p.proname, p.prosecdef, p.proconfig, p.oid, p.prosrc,
           has_function_privilege('anon', p.oid, 'execute')          AS anon_x,
           has_function_privilege('authenticated', p.oid, 'execute') AS auth_x,
           has_function_privilege('service_role', p.oid, 'execute')  AS svc_x
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN ('dar_dashboard_metrics', 'dar_days_without_core', 'prescribed_hours_matrix')
  LOOP
    IF r.prosecdef THEN RAISE EXCEPTION '% must stay SECURITY INVOKER', r.proname; END IF;
    IF r.anon_x THEN RAISE EXCEPTION '% must not be executable by anon', r.proname; END IF;
    IF r.prosrc NOT LIKE '%detachment_served_on%' THEN RAISE EXCEPTION '% is not date-aware', r.proname; END IF;
    IF r.proname = 'dar_dashboard_metrics' AND (
         NOT r.auth_x OR NOT r.svc_x
         OR r.proconfig IS DISTINCT FROM ARRAY['search_path=public, extensions, pg_temp']) THEN
      RAISE EXCEPTION 'dar_dashboard_metrics grants/settings are wrong';
    END IF;
    IF r.proname = 'dar_days_without_core' AND (
         r.auth_x OR r.svc_x
         OR r.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
         OR r.prosrc NOT LIKE '%d.status in (''operational'', ''single_post'')%') THEN
      RAISE EXCEPTION 'dar_days_without_core grants/settings/cohort filter are wrong';
    END IF;
    IF r.proname = 'prescribed_hours_matrix' AND (NOT r.auth_x OR NOT r.svc_x) THEN
      RAISE EXCEPTION 'prescribed_hours_matrix grants are wrong';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('dar_dashboard_metrics', 'dar_days_without_core', 'prescribed_hours_matrix')) <> 3 THEN
    RAISE EXCEPTION 'expected exactly one of each replaced routine (a changed signature would leave an overload)';
  END IF;

  -- Views: security_invoker, service_role-only reads, same column list and order, date-aware definition.
  FOR r IN
    SELECT c.relname, c.oid, c.reloptions
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ('v_single_post_dtr', 'v_single_post_soundoffs')
  LOOP
    IF r.reloptions IS NULL OR NOT ('security_invoker=true' = ANY (r.reloptions)) THEN
      RAISE EXCEPTION '% lost security_invoker', r.relname;
    END IF;
    IF has_table_privilege('anon', r.oid, 'select') OR has_table_privilege('authenticated', r.oid, 'select')
       OR NOT has_table_privilege('service_role', r.oid, 'select') THEN
      RAISE EXCEPTION '% grants are wrong (service_role only)', r.relname;
    END IF;
    IF pg_get_viewdef(r.oid) NOT LIKE '%detachment_served_on%' OR pg_get_viewdef(r.oid) NOT LIKE '%detachment_status_on%' THEN
      RAISE EXCEPTION '% is not date-aware', r.relname;
    END IF;
    SELECT string_agg(a.attname, ',' ORDER BY a.attnum) INTO v_cols
      FROM pg_attribute a WHERE a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped;
    IF r.relname = 'v_single_post_dtr' AND v_cols IS DISTINCT FROM
       'id,guard_id,guard_name,detachment_id,detachment_name,client_name,work_date,status,shift,time_in,time_out,hours_worked,hours_rendered,confirmed_at,manually_edited_by,edit_reason_code,flag_type,source' THEN
      RAISE EXCEPTION 'v_single_post_dtr column list/order changed';
    END IF;
    IF r.relname = 'v_single_post_soundoffs' AND v_cols IS DISTINCT FROM 'id,guard_id,guard_name,detachment_id,type,shift,hours_rendered,photo_url,latitude,longitude,submitted_at,submitted_by,work_date' THEN
      RAISE EXCEPTION 'v_single_post_soundoffs column list/order changed';
    END IF;
    IF r.relname = 'v_single_post_soundoffs' AND (SELECT format_type(a.atttypid, a.atttypmod) FROM pg_attribute a
           WHERE a.attrelid = r.oid AND a.attname = 'work_date') <> 'date' THEN
      RAISE EXCEPTION 'v_single_post_soundoffs.work_date must stay a date';
    END IF;
  END LOOP;
END $$;  -- replay-ok: pure catalog assertion (privileges, settings, definitions), no data rows involved
