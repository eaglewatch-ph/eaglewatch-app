-- supabase/migrations/20270322100000_non_compliance_rows_date_range.sql
-- Non-Compliance: read only the period's duty days instead of the whole history (issue 581).
--
-- WHY. A page change took about 1 s in the database for a viewer who sees every store. v_uir_guard_attendance's NOT EXISTS ("no live start /
-- day-off that Manila day") compared submitted_at with timezone(..., d.work_date) calls. Those are not leakproof, so under row security the
-- range could not become an index condition and each duty row read all of the guard's starts and day-offs (about 200 rows; 731,000 of the
-- 769,000 buffer hits of the day list). Without row security it was fast, which is why earlier timings missed it.
--
-- WHAT. (1) view public.v_uir_guard_attendance, restated from 20261125130100: the day's bounds become plain columns of a LATERAL subquery with
-- OFFSET 0 (which keeps it from being flattened). Same columns, order, types and rows; security_invoker, grants and comment restated.
-- (2) public.non_compliance_rows, restated in full from 20270312100100: only its `lack` and `dev` parts differ. `lack` reads the days from
-- v_uir_guard_attendance with a redundant evidence_at range, instead of v_uir_shortfall_daily (whose UIR count was not used here); the
-- for_revision / rejected rows get the same redundant range on deviation_at. Columns, row_key and row_uid text, signature, attributes and
-- grants are unchanged.
--
-- TWO PLACES, ONE RULE. The "this client requires UIRs" rule of v_uir_shortfall_daily is now also written out in non_compliance_rows: change
-- both together. supabase/tests/non_compliance_view.test.sql compares the two.
--
-- BENCHMARK (private local stack, Supabase image, 68k duty rows / 117k sound-offs / 25k UIRs, jit off; ms old -> new): non_compliance_view
-- 30 days admin 520-620 -> 210-240; non_compliance_rows 30 days admin about 500 -> 160, 15-site SA about 95 -> 50; uir_shortfall_by_guard
-- admin 30 days 570-770 -> 115-160, 245 days 3,900 -> 920-1,040; uir_shortfall_by_day similar. Taken on a busy machine: ranges, not exact
-- figures. Old and new results had identical fingerprints, as admin and as a Security Assistant, over 30 and 245 days.
--
-- CUSTOM AND GENERIC PLANS (same stack; 8 calls on one connection with plan_cache_mode = auto, then 2 forced generic and 2 forced custom; two
-- interleaved runs, 30 days; ms old -> new). No sixth-call cliff, so no plan_cache_mode pin:
--   non_compliance_view, admin, 232 sites: calls 1-5 470-525 -> 187-244, calls 6-8 499-590 -> 188-228, forced generic 529-590 -> 190-241
--   non_compliance_view, SA, 16 sites:     calls 1-5 104-144 -> 63-87,   calls 6-8 92-139 -> 56-66,    forced generic 95-133 -> 60-75
--   non_compliance_rows, one guard, admin: calls 1-8 25-35 -> 22-42,     forced generic 32-42 -> 25-40
--   non_compliance_rows, one guard, SA:    calls 1-8 27-44 -> 22-34,     forced generic 26-51 -> 19-20
-- With one guard the generic plan reads more than the custom one (buffers: admin 7,847 against 2,717, SA 5,532 against 4,478; the old body
-- 13,570 against 7,337 and 15,605 against 9,889), and there Postgres kept the custom plan after call 6.
--
-- ROLLBACK: re-run the `create or replace view public.v_uir_guard_attendance` statement of 20261125130100_uir_shortfall_by_guard_bounded.sql,
-- plus its revoke / grant / comment lines, and the `CREATE OR REPLACE FUNCTION public.non_compliance_rows` statement of
-- 20270312100100_non_compliance_uir_any_site.sql.
--
-- admin-tier-ok: non_compliance_rows — gated on is_admin_tier() itself; the only legacy call is get_consecutive_streaks(), a DEFINER helper with its own gate, exactly as non_compliance_load calls it

set local lock_timeout = '5s';

create or replace view public.v_uir_guard_attendance
with (security_invoker = true) as
select gs.guard_id, gs.store_id, gs.detachment_id, gs.shift,
       (gs.submitted_at at time zone 'Asia/Manila')::date as report_date,
       gs.submitted_at as evidence_at
from public.guard_soundoffs gs
where gs.type = 'start' and gs.deleted_at is null
union all
select d.guard_id, d.store_id, d.detachment_id, d.shift, d.work_date as report_date,
       (d.work_date::timestamp at time zone 'Asia/Manila') as evidence_at
from public.dtr_entries d
-- The Manila day of the duty row, as plain columns. OFFSET 0 keeps it from being folded back into the NOT EXISTS below (issue 581).
cross join lateral (
  select (d.work_date::timestamp at time zone 'Asia/Manila') as day_start,
         ((d.work_date + 1)::timestamp at time zone 'Asia/Manila') as day_end
  offset 0
) b
where d.status = 'present'
  and coalesce(d.hours_worked, d.hours_rendered, 0) > 0
  and (d.store_id is not null or d.detachment_id is not null)
  and (
    -- Confirmation must cover the latest manual edit, not an earlier value.
    (d.manually_edited_at is not null and d.manually_edited_by is not null
      and d.confirmed_by is not null and d.confirmed_at >= d.manually_edited_at)
    or (
      d.manually_edited_at is null and d.shift = 'DS'
      and exists (
        select 1 from public.guard_soundoffs ending
        where ending.guard_id = d.guard_id
          and ending.type = 'end' and ending.deleted_at is null
          and ending.shift = 'DS' and ending.submitted_at = d.time_out
          and ending.store_id is not distinct from d.store_id
          and ending.detachment_id is not distinct from d.detachment_id
          and ending.hours_rendered > 0 and ending.hours_rendered <= 24
          and (ending.submitted_at at time zone 'Asia/Manila')::date = d.work_date
          and ((ending.submitted_at at time zone 'Asia/Manila')
               - ending.hours_rendered * interval '1 hour')::date = d.work_date
      )
    )
  )
  -- A fallback cannot add a second site/day or contradict a live day-off.
  and not exists (
    select 1 from public.guard_soundoffs live
    where live.guard_id = d.guard_id and live.deleted_at is null
      and live.type in ('start', 'day_off')
      -- b's columns, not the timezone() calls: those are not leakproof, so under row security the range could not reach the index and every
      -- duty row read all the guard's starts and day-offs.
      and live.submitted_at >= b.day_start
      and live.submitted_at < b.day_end
  );

revoke all on public.v_uir_guard_attendance from public, anon, authenticated;
grant select on public.v_uir_guard_attendance to authenticated, service_role;
comment on view public.v_uir_guard_attendance is
  'UIR eligibility: live starts, confirmed manual positive attendance, or live same-day DS ends. Orphan NS ends and conflicting day-off evidence never qualify as fallbacks. evidence_at is a timestamp that always lies inside the row''s report_date (the sound-off''s submitted_at, or the Manila start of the DTR work day), so a reader can add a redundant evidence_at range to a report_date predicate and reach an index under RLS.';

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
  -- UIR, lacking (issue 411): the duty days of these detachments at a client that requires UIRs, each with the count of UIRs filed at ANY site.
  -- The days are read from v_uir_guard_attendance, not from v_uir_shortfall_daily (issue 581): that view counts UIRs nobody uses here, and it
  -- hides evidence_at. The evidence_at range is redundant with the report_date line on purpose: it is leakproof, so under row security the
  -- sound-off arm can use the submitted_at indexes instead of reading the whole history. The joins and the CASE are the view's rule for "this
  -- client requires UIRs": change both together (supabase/tests/non_compliance_view.test.sql compares the two).
  -- Every listed day is asked about, not only the short ones; a day the function returns no row for is dropped (a hidden live start cancels it),
  -- never read as 0.
  lack as materialized (
    select distinct a.guard_id, a.detachment_id, a.store_id, a.report_date, a.shift
      from public.v_uir_guard_attendance a
      left join public.detachments d  on d.id  = a.detachment_id
      left join public.stores st      on st.id = a.store_id
      left join public.detachments sd on sd.id = st.detachment_id
      left join public.clients cs     on cs.id = coalesce(st.client_id, sd.client_id)
      left join public.clients cd     on cd.id = d.client_id
     where a.detachment_id = any(p_detachment_ids)
       and a.report_date between p_period_start and p_period_end
       and a.evidence_at >= (p_period_start::timestamp at time zone 'Asia/Manila')
       and a.evidence_at <  ((p_period_end + 1)::timestamp at time zone 'Asia/Manila')
       and (p_guard_id is null or a.guard_id = p_guard_id)
       and (case when cs.id is not null
                 then case when cs.uirs_required then coalesce(cs.uirs_required_since, '-infinity'::date) end
                 else case when cd.uirs_required then coalesce(cd.uirs_required_since, '-infinity'::date) end
            end) <= a.report_date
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
       -- redundant with the line above and leakproof, as in lack: deviation_at is the UIR's incident_date for these two kinds
       and f.deviation_at >= (p_period_start::timestamp at time zone 'Asia/Manila')
       and f.deviation_at <  ((p_period_end + 1)::timestamp at time zone 'Asia/Manila')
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

DO $verify$
DECLARE
  offender text;
BEGIN
  IF NOT coalesce((SELECT c.reloptions @> ARRAY['security_invoker=true'] FROM pg_class c WHERE c.oid = 'public.v_uir_guard_attendance'::regclass), false) THEN
    RAISE EXCEPTION 'v_uir_guard_attendance lost security_invoker';
  END IF;
  -- Allowlist read from the ACL: PUBLIC (grantee 0) and anon hold nothing, authenticated holds SELECT only.
  SELECT string_agg(format('%s (%s)', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END, a.privilege_type), ', ')
    INTO offender
    FROM pg_class c
   CROSS JOIN LATERAL aclexplode(c.relacl) a
   WHERE c.oid = 'public.v_uir_guard_attendance'::regclass
     AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
     AND NOT (pg_get_userbyid(a.grantee) = 'authenticated' AND a.privilege_type = 'SELECT');
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'v_uir_guard_attendance has unexpected privileges: %', offender;
  END IF;
  -- The ACL list names direct table entries; these also see column and inherited privileges.
  IF has_table_privilege('anon', 'public.v_uir_guard_attendance', 'select, insert, update, delete, truncate, references, trigger, maintain')
     OR has_table_privilege('authenticated', 'public.v_uir_guard_attendance', 'insert, update, delete, truncate, references, trigger, maintain')
     OR has_any_column_privilege('anon', 'public.v_uir_guard_attendance', 'select, insert, update, references')
     OR has_any_column_privilege('authenticated', 'public.v_uir_guard_attendance', 'insert, update, references') THEN
    RAISE EXCEPTION 'v_uir_guard_attendance has unexpected effective privileges for anon or authenticated';
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.v_uir_guard_attendance', 'select')
     OR NOT has_table_privilege('service_role', 'public.v_uir_guard_attendance', 'select') THEN
    RAISE EXCEPTION 'v_uir_guard_attendance is not readable by authenticated and service_role';
  END IF;
END
$verify$;
