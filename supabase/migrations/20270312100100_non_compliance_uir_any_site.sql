-- supabase/migrations/20270312100100_non_compliance_uir_any_site.sql
-- Non-Compliance: a UIR filed at any site counts toward the guard's duty day (issue 411).
--
-- WHY. The 2-UIR target is per guard and duty day, at ANY site. non_compliance_rows is SECURITY INVOKER and took its `lacking` rows from
-- v_uir_deviations, whose count is what the caller's row security shows: an SA of one site saw "1 of 2" (or none) when the other UIR was
-- filed at another SA's site, and a short day could read complete when a night-shift start there was hidden.
--
-- WHAT. public.non_compliance_rows restated in full from 20261109100001; only its UIR part differs. The `lacking` rows are the days of
-- v_uir_shortfall_daily with the count of public.uir_guard_day_counts (20270311100000, called once with every listed guard), kept when
-- under 2. A listed day with no count row is dropped, as in the 20270311100000 readers: it is cancelled by a live start the caller cannot
-- see (a DTR-only day). for_revision / rejected rows still come from v_uir_deviations. Columns, row_key and row_uid text, signature, attributes and
-- grants are unchanged. The views are not touched.
--
-- BENCHMARK (private local stack, Supabase image, 47k starts / 33k UIRs / 48k DTR rows, non_compliance_view, 8 calls on one connection after a
-- warm-up, jit off; median ms old -> new): admin 366 days 1964 -> 1712, admin 31 days 245 -> 207, 15-site SA 366 days 209 -> 183, 15-site SA
-- 31 days 44 -> 47. Admin rows and payload are identical to the old body; the SA loses only UIR rows (366 days: 5858 -> 5670).
-- Measured before days with no returned row were dropped (a left join became an inner join).
--
-- ROLLBACK: re-run the `CREATE OR REPLACE FUNCTION public.non_compliance_rows` statement of 20261109100001_non_compliance_view.sql.
--
-- admin-tier-ok: non_compliance_rows — gated on is_admin_tier() itself; the only legacy call is get_consecutive_streaks(), a DEFINER helper with its own gate, exactly as non_compliance_load calls it

set local lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.non_compliance_rows(
    p_detachment_ids uuid[], p_period_start date, p_period_end date, p_client_kind text, p_guard_id uuid DEFAULT NULL)
 RETURNS TABLE(category text, kind text, row_key text, row_uid text, guard_id uuid, guard_name text, guard_code text,
               detachment_id uuid, detachment_name text, sa_id uuid, sa_name text, row_date date, row_at timestamptz, shift text,
               duty_streak_days int, off_streak_days int, streak_start_evidence jsonb, uir_id uuid, uir_count int, inspection_id uuid)
 LANGUAGE plpgsql
 STABLE
 ROWS 40000
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
begin
  if not (public.is_active_user() and ((SELECT public.is_admin_tier())
          or exists (select 1 from public.profiles p where p.id = auth.uid() and p.roles && array['supervisor', 'sa']::text[]))) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  -- get_consecutive_streaks(NULL ids) means "every detachment": never let a NULL scope reach it.
  p_detachment_ids := coalesce(p_detachment_ids, '{}'::uuid[]);

  return query
  with
  -- alphabetically-first SA per detachment (DISTINCT ON tie-break: name, then id)
  sa as (
    select distinct on (ds.detachment_id) ds.detachment_id as det_id, e.id as sa_id,
           coalesce(e.full_name, '(unnamed SA)') as sa_name
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
     where e.employee_type = 'sa' and ds.detachment_id = any(p_detachment_ids)
     order by ds.detachment_id, coalesce(e.full_name, '(unnamed SA)'), e.id
  ),
  unm as (
    select 'attendance'::text as category, 'unmanned'::text as kind,
           'unmanned:' || u.id::text as row_key, 'unmanned:' || u.id::text as row_uid,
           null::uuid as g_id, null::text as raw_name, u.detachment_id as det_id, null::uuid as insp_sa_id, false as is_insp,
           u.work_date as r_date, null::timestamptz as r_at, u.shift as shift,
           null::bigint as duty_d, null::bigint as off_d, null::text as evid, null::uuid as uir, null::int as ucount, null::uuid as insp
      from public.unmanned_post_reviews u
     where u.detachment_id = any(p_detachment_ids)
       and u.work_date between p_period_start and p_period_end
       and u.review_status = 'approved'
  ),
  inc as (
    select 'attendance'::text, v.incident_type,
           v.incident_type || ':' || v.guard_id::text || ':' || to_char(v.incident_date, 'YYYY-MM-DD'),
           'inc:' || v.incident_type || ':' || v.source_id::text,
           v.guard_id, null::text, v.detachment_id, null::uuid, false,
           v.incident_date, v.incident_at, v.shift,
           null::bigint, null::bigint, null::text, null::uuid, null::int, null::uuid
      from public.v_dtr_noncompliance_incidents v
     where v.detachment_id = any(p_detachment_ids)
       and v.incident_date between p_period_start and p_period_end
       and v.incident_type in ('late_start', 'missing_end')
       and (p_guard_id is null or v.guard_id = p_guard_id)
  ),
  stk as (
    select 'attendance'::text, f.kind,
           f.kind || ':' || s.guard_id::text || ':' || to_char(s.work_date, 'YYYY-MM-DD'),
           'streak:' || f.kind || ':' || s.guard_id::text || ':' || s.detachment_id::text || ':' || to_char(s.work_date, 'YYYY-MM-DD'),
           s.guard_id, null::text, s.detachment_id, null::uuid, false,
           s.work_date, null::timestamptz, s.shift,
           s.duty_streak_days, s.off_streak_days, s.streak_start_evidence, null::uuid, null::int, null::uuid
      from public.get_consecutive_streaks(p_guard_id, p_detachment_ids, p_period_start, p_period_end) s
     cross join lateral (values ('seven_day'::text, s.duty_streak_days >= 7),
                                ('two_off'::text,   s.off_streak_days >= 2)) f(kind, ok)
     where f.ok
  ),
  -- UIR, lacking (issue 411): the days the view lists, each with the count of UIRs filed at ANY site. The view counts only what the
  -- caller's row security shows, so a UIR (or a night-shift start) at another SA's site is missing from it. Every listed day is asked
  -- about, not only the short ones; a day the function returns no row for is dropped (a hidden live start cancels it), never read as 0.
  lack as materialized (
    select s.guard_id, s.detachment_id, s.store_id, s.report_date, s.shift, s.uir_count
      from public.v_uir_shortfall_daily s
     where s.detachment_id = any(p_detachment_ids)
       and s.report_date between p_period_start and p_period_end
       and (p_guard_id is null or s.guard_id = p_guard_id)
  ),
  dc as (
    select c.guard_id, c.duty_date, c.uir_count
      from public.uir_guard_day_counts(
             (select coalesce(array_agg(distinct l.guard_id), '{}'::uuid[]) from lack l), p_period_start, p_period_end) c
  ),
  dev as (
    select l.guard_id, l.detachment_id, l.store_id, l.report_date as deviation_date, 'lacking'::text as kind, null::uuid as uir_id,
           dc.uir_count, null::timestamptz as deviation_at, l.shift
      from lack l
      join dc on dc.guard_id = l.guard_id and dc.duty_date = l.report_date
     where dc.uir_count < 2
    union all
    select f.guard_id, f.detachment_id, f.store_id, f.deviation_date, f.kind, f.uir_id, f.uir_count, f.deviation_at, f.shift
      from public.v_uir_deviations f
     where f.kind in ('for_revision', 'rejected')
       and f.detachment_id = any(p_detachment_ids)
       and f.deviation_date between p_period_start and p_period_end
       and (p_guard_id is null or f.guard_id = p_guard_id)
  ),
  uir as (
    select 'uir'::text, v.kind,
           'uir-' || v.kind || ':' || coalesce(v.uir_id::text, v.guard_id::text || ':' || v.detachment_id::text)
             || ':' || to_char(v.deviation_date, 'YYYY-MM-DD'),
           'uir:' || v.kind || ':' || coalesce(v.uir_id::text,
             concat_ws(':', v.guard_id::text, v.detachment_id::text, coalesce(v.store_id::text, ''),
                       to_char(v.deviation_date, 'YYYY-MM-DD'), coalesce(v.shift, ''))),
           v.guard_id, null::text, v.detachment_id, null::uuid, false,
           v.deviation_date, v.deviation_at, v.shift,
           null::bigint, null::bigint, null::text, v.uir_id, v.uir_count::int, null::uuid
      from dev v
  ),
  -- inspections: PHT period bounds, exclusive upper bound
  insp as materialized (
    select i.*
      from public.v_inspection_deviations i
     where i.client_kind = p_client_kind
       and i.detachment_id = any(p_detachment_ids)
       and i.submitted_at >= (p_period_start::timestamp at time zone 'Asia/Manila')
       and i.submitted_at <  ((p_period_end + 1)::timestamp at time zone 'Asia/Manila')
  ),
  -- each distinct typed name is resolved ONCE, SET-BASED, with the semantics of inspection_guard_name_match (kept above as the public
  -- scalar; its pgTAP parity proof pins the two together). The scalar costs ~30 ms a call (two ILIKE prefix scans of employees), i.e.
  -- ~22 s for 689 names; here the guards are hash-joined on the last-name part (full_name up to the first ', ') and the original ILIKE
  -- stays as the final predicate on the few candidates, so the result is exact. a and b hold no whitespace, comma or wildcard, so
  -- "full_name ILIKE a || ', ' || b || '%'" implies "lower(split_part(full_name, ', ', 1)) = lower(a)" (the join key is a pure prefilter).
  nm_names as (
    select distinct i.guard_name as nm from insp i
     where i.guard_id is null and i.guard_name is not null and i.guard_name <> ''
  ),
  nm_parts as (
    select n.nm,
           translate(t.toks[1], E'%_"\\', '') as a,
           translate(t.toks[2], E'%_"\\', '') as b
      from nm_names n
     cross join lateral (
       select array(select w.t
                      from regexp_split_to_table(
                             replace(regexp_replace(n.nm, '^(Sg\.?\s+|Sgt\.?\s+|PSO\.?\s+)', '', 'i'), ',', ' '), '\s+') as w(t)
                     where w.t <> '') as toks) t
     where coalesce(array_length(t.toks, 1), 0) >= 2
  ),
  nm_guards as materialized (
    select e.id, e.full_name, lower(split_part(e.full_name, ', ', 1)) as last_key
      from public.employees e
     where e.employee_type = 'guard' and e.full_name is not null
  ),
  nm as materialized (
    select c.nm, case when count(*) = 1 then (array_agg(c.id))[1] end as gid
      from (
        -- UNION (not ALL): a guard matching both orders counts once
        select p.nm, g.id
          from nm_parts p
          join nm_guards g on g.last_key = lower(p.a)
         where p.a <> '' and p.b <> '' and g.full_name ilike p.a || ', ' || p.b || '%'
        union
        select p.nm, g.id
          from nm_parts p
          join nm_guards g on g.last_key = lower(p.b)
         where p.a <> '' and p.b <> '' and g.full_name ilike p.b || ', ' || p.a || '%'
      ) c
     group by c.nm
  ),
  ins as (
    select 'inspection'::text, f.kind,
           'insp-' || f.kind || ':' || i.id::text,
           'insp:' || f.kind || ':' || i.id::text,
           coalesce(i.guard_id, nm.gid), i.guard_name, i.detachment_id, i.sa_id, true,
           (i.submitted_at at time zone 'Asia/Manila')::date, i.submitted_at, null::text,
           null::bigint, null::bigint, null::text, null::uuid, null::int, i.id
      from insp i
      left join nm on i.guard_id is null and nm.nm = i.guard_name
     cross join lateral (values ('haircut'::text,        i.haircut_flagged),
                                ('uniform'::text,        i.uniform_flagged),
                                ('bearing'::text,        i.bearing_low),
                                ('attitude'::text,       i.attitude_low),
                                ('logbook'::text,        i.logbook_flagged),
                                ('sec_procedures'::text, i.sec_procedures_low)) f(kind, ok)
     where f.ok
       and (p_guard_id is null or coalesce(i.guard_id, nm.gid) = p_guard_id)
  ),
  base as (
    select * from unm union all select * from inc union all select * from stk
    union all select * from uir union all select * from ins
  )
  select b.category, b.kind, b.row_key, b.row_uid, b.g_id,
         case when e.id is not null then coalesce(e.full_name, '') else b.raw_name end,
         e.guard_code,
         b.det_id, coalesce(d.name, ''),
         case when b.is_insp then b.insp_sa_id else sa.sa_id end,
         case when b.is_insp then (case when se.id is not null then coalesce(se.full_name, '') end) else sa.sa_name end,
         b.r_date, b.r_at, b.shift,
         b.duty_d::int, b.off_d::int, to_jsonb(b.evid), b.uir, b.ucount, b.insp
    from base b
    left join public.employees e  on e.id = b.g_id
    left join public.detachments d on d.id = b.det_id
    left join sa on sa.det_id = b.det_id
    left join public.employees se on se.id = b.insp_sa_id;
end;
$function$;

-- definer-grant-ok: non_compliance_rows is SECURITY INVOKER, not DEFINER; the revoke/grant below is the explicit grant h28 asks for.
REVOKE EXECUTE ON FUNCTION public.non_compliance_rows(uuid[], date, date, text, uuid) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.non_compliance_rows(uuid[], date, date, text, uuid) TO authenticated, service_role;

-- ---- postconditions (every run; pg_catalog only) --------------------------------------------------------------------------------------------
DO $verify$
DECLARE
  v_oid oid := 'public.non_compliance_rows(uuid[], date, date, text, uuid)'::regprocedure::oid;
BEGIN
  IF has_function_privilege('anon', v_oid, 'execute') THEN
    RAISE EXCEPTION 'anon can execute non_compliance_rows';
  END IF;
  IF NOT has_function_privilege('authenticated', v_oid, 'execute')
     OR NOT has_function_privilege('service_role', v_oid, 'execute') THEN
    RAISE EXCEPTION 'authenticated / service_role cannot execute non_compliance_rows';
  END IF;
  IF (SELECT p.prosecdef OR p.provolatile <> 's' OR NOT (coalesce(p.proconfig, '{}') @> ARRAY['search_path=public']) OR p.prorows <> 40000
        FROM pg_proc p WHERE p.oid = v_oid) THEN
    RAISE EXCEPTION 'non_compliance_rows must be SECURITY INVOKER, STABLE, ROWS 40000, search_path public';
  END IF;
END
$verify$;
