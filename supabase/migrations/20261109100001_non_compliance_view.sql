-- Non-compliance "All" + server-side paging (plan docs/superpowers/plans/2026-11-06-nc-all-paging.md, Task 1).
--
-- WHY. The SA Non-compliance pages (McDonald's, Planet Sports) shipped every raw deviation row for the period to the server and then to the
-- browser, and resolved 2,580 McDonald's inspections that carry only a typed guard name with one `employees` query per distinct name. An
-- all-time range is ~30-37k rows. The counting, the leaderboards, the guard-name matching and the table paging move into the database;
-- only the visible page of each table travels.
--
-- THE CHANGE (all additive; non_compliance_load stays untouched and is dropped in a later migration once this has been live a week):
--   inspection_guard_name_match(text)  ported from the former lib/deviations/inspection-name-match.ts (deleted in this PR) (+ the employees lookup of the loader)
--   non_compliance_rows(...)           the normalized deviation rows (same sources/filters as non_compliance_load, same fan-outs and
--                                      keys as noncompliance-loader.ts), each with TWO identities:
--                                        row_key  the legacy deviation key - the join key of deviation_actions; MAY COLLIDE (a guard's DS
--                                                 and NS UIR-lacking rows share one) - action association only
--                                        row_uid  unique per row, from the source's real identity - paging / React keys
--                                      No de-duplication anywhere: every source row keeps its multiplicity.
--                                      Typed inspection guard names are resolved SET-BASED inside it, not by calling inspection_guard_name_match per name
--                                      (measured ~32 ms a call, 22 s for 689 names); the scalar stays as the public function, parity pinned in pgTAP.
--   non_compliance_view(...)           summary (totals, kind counts, top-100 leaderboards, duty warnings) + the requested pages,
--                                      evaluating non_compliance_rows ONCE; no action histories (they are never cached)
--   non_compliance_actions(...)        action histories for a set of keys, scoped by key AND detachment
--   non_compliance_earliest(...)       lower bound of every row_date (the "All" period chip)
--   v_dtr_noncompliance_incidents      gains `source_id uuid` as its LAST column (the DTR entry / sound-off id), so two qualifying late
--                                      starts in one group get distinct row_uids.
--
-- RULES.
--   * SECURITY INVOKER + STABLE + search_path public: what a viewer sees is what their RLS shows them (as non_compliance_load). Every
--     entry point is gated on the admin tier OR a supervisor/sa profile; the admin tier is is_admin_tier(), never the literal 'admin'
--     inside is_sa_supervisor_or_admin() (AGENTS.md). The nested SECURITY DEFINER streak helpers keep their own gate.
--   * The admin-tier lint follows calls: the two streak helpers below are legacy SECURITY DEFINER functions that still check the 'admin'
--     literal (admin-tier batches B3-B5 rewrite them), and the gate of OUR functions is the tier. Same call as non_compliance_load makes:
-- admin-tier-ok: non_compliance_rows — gated on is_admin_tier() itself; the only legacy call is get_consecutive_streaks(), a DEFINER helper with its own gate, exactly as non_compliance_load calls it
-- admin-tier-ok: non_compliance_view — gated on is_admin_tier() itself; its legacy calls are get_current_duty_streaks() (DEFINER helper, own gate) and non_compliance_rows (opted out above)
--   * Inspections use PHT: row_date = (submitted_at AT TIME ZONE 'Asia/Manila')::date and the period bounds are
--     [start 00:00 PHT, end+1 00:00 PHT) - exclusive upper bound. (non_compliance_load used UTC dates and an inclusive upper bound.)
--   * SA attribution (everything but inspections, which keep their own sa_id) = the alphabetically first SA of the detachment
--     (DISTINCT ON detachment, name, then id).
--   * Page order: row_date DESC, row_at DESC NULLS LAST, row_uid ASC. Keyset ("after") continues strictly after a tuple in that order.
--
-- RELEASE: needs the owner's explicit go before it reaches prod; apply via apply_migration (never db push) BEFORE the code merges (dry
-- run first). Verify the EFFECT: prosecdef = false, provolatile = 's', proconfig = {search_path=public}, proacl (authenticated +
-- service_role, no anon), the view's last column + reloptions, and a timed call as role authenticated under custom AND generic plans.
-- BACKOUT: code revert (the functions are additive; the view column is harmless). DROP the five functions once no code uses them.

-- ---------------------------------------------------------------------------
-- 1. v_dtr_noncompliance_incidents: append source_id (last column), definition otherwise verbatim from the live view
--    (20260528190000 + the later column-less replays). security_invoker and the grants survive CREATE OR REPLACE; both are
--    re-asserted below and checked in the verification block.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_dtr_noncompliance_incidents AS
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'missing_start'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift,
    d.id AS source_id
   FROM dtr_entries d
  WHERE d.status = 'present'::text AND d.time_in IS NULL AND d.time_out IS NOT NULL
UNION ALL
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'missing_end'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift,
    d.id AS source_id
   FROM dtr_entries d
  WHERE d.status = 'present'::text AND d.time_in IS NOT NULL AND d.time_out IS NULL
    AND d.work_date < (now() AT TIME ZONE 'Asia/Manila')::date
UNION ALL
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'sa_corrected_no_soundoff'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift,
    d.id AS source_id
   FROM dtr_entries d
  WHERE d.edit_reason_code = 'no_soundoff_submitted'::text
UNION ALL
 SELECT s.guard_id,
    s.detachment_id,
    s.submitted_at::date AS incident_date,
    'late_start'::text AS incident_type,
    s.submitted_at AS incident_at,
    s.shift,
    s.id AS source_id
   FROM guard_soundoffs s
  WHERE s.type = 'start'::text
    AND ((s.shift = 'DS'::text AND (EXTRACT(hour FROM s.submitted_at) * 60::numeric + EXTRACT(minute FROM s.submitted_at)) > 510::numeric)
      OR (s.shift = 'NS'::text AND (EXTRACT(hour FROM s.submitted_at) * 60::numeric + EXTRACT(minute FROM s.submitted_at)) > 1230::numeric))
UNION ALL
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'missed_day_off_soundoff'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift,
    d.id AS source_id
   FROM dtr_entries d
     LEFT JOIN guard_soundoffs s
       ON s.guard_id = d.guard_id
      AND s.submitted_at::date = d.work_date
      AND s.type = 'day_off'::text
  WHERE d.status = 'day_off'::text AND s.id IS NULL;

ALTER VIEW public.v_dtr_noncompliance_incidents SET (security_invoker = true);

-- ---------------------------------------------------------------------------
-- 2. inspection_guard_name_match: a free-text inspection guard name -> the one matching guard, else NULL.
--    Ported from the former lib/deviations/inspection-name-match.ts (deleted in this PR) (parseInspectionName + sanitizeToken + inspectionNameOrFilter) and the loader's
--    lookup (employee_type = 'guard', exactly one match). The TS TWO-TOKEN LIMITATION is kept on purpose: only the first two
--    whitespace-separated tokens are used ("Sg. Dela Cruz, Juan" matches on Dela/Cruz). Gated like the other entry points.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.inspection_guard_name_match(p_raw text)
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
declare
  v_tokens text[];
  v_a text;
  v_b text;
  v_ids uuid[];
begin
  if not (public.is_active_user() and ((SELECT public.is_admin_tier())
          or exists (select 1 from public.profiles p where p.id = auth.uid() and p.roles && array['supervisor', 'sa']::text[]))) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  if p_raw is null then
    return null;
  end if;

  -- strip a leading Sg. / Sgt. / PSO. (dot optional, whitespace required), commas -> spaces, split on whitespace
  v_tokens := array(
    select t
      from regexp_split_to_table(
             replace(regexp_replace(p_raw, '^(Sg\.?\s+|Sgt\.?\s+|PSO\.?\s+)', '', 'i'), ',', ' '), '\s+') as t
     where t <> '');
  if coalesce(array_length(v_tokens, 1), 0) < 2 then
    return null;
  end if;

  -- sanitizeToken: drop % _ " \ (they would change the meaning of the pattern; no real name contains them)
  v_a := translate(v_tokens[1], E'%_"\\', '');
  v_b := translate(v_tokens[2], E'%_"\\', '');
  if v_a = '' or v_b = '' then
    return null;
  end if;

  select array_agg(m.id) into v_ids
    from (select e.id
            from public.employees e
           where e.employee_type = 'guard'
             and (e.full_name ilike v_a || ', ' || v_b || '%' or e.full_name ilike v_b || ', ' || v_a || '%')
           limit 2) m;
  if coalesce(array_length(v_ids, 1), 0) = 1 then
    return v_ids[1];
  end if;
  return null;
end;
$function$;

-- ---------------------------------------------------------------------------
-- 3. non_compliance_rows: the normalized deviation rows.
--    Sources/filters = non_compliance_load (20260908000000, section 3); fan-outs and keys = noncompliance-loader.ts:367-585.
--    The guard filter does NOT drop unmanned rows (today's behaviour). Unordered; the view orders.
-- ---------------------------------------------------------------------------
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
      from public.v_uir_deviations v
     where v.detachment_id = any(p_detachment_ids)
       and v.deviation_date between p_period_start and p_period_end
       and (p_guard_id is null or v.guard_id = p_guard_id)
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

-- ---------------------------------------------------------------------------
-- 4. non_compliance_view: summary + requested pages, rows evaluated ONCE.
--    p_pages = {"<category>": {"kind": text|null, "offset": int, "limit": int, "after": {"row_date","row_at","row_uid"}|null}}
--    One SQL statement (materialized CTEs) so the rows are built a single time for the counts, the leaderboards and every page.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.non_compliance_view(
    p_detachment_ids uuid[], p_period_start date, p_period_end date, p_client_kind text, p_guard_id uuid, p_search text, p_pages jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
declare
  v_q text := lower(btrim(coalesce(p_search, '')));
  v_result jsonb;
begin
  if not (public.is_active_user() and ((SELECT public.is_admin_tier())
          or exists (select 1 from public.profiles p where p.id = auth.uid() and p.roles && array['supervisor', 'sa']::text[]))) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  p_detachment_ids := coalesce(p_detachment_ids, '{}'::uuid[]);

  v_result := (
  with
  r as materialized (
    select * from public.non_compliance_rows(p_detachment_ids, p_period_start, p_period_end, p_client_kind, p_guard_id)
  ),
  -- search = literal, case-insensitive substring over guard name, guard code, detachment name
  f as materialized (
    select r.* from r
     where v_q = ''
        or strpos(lower(coalesce(r.guard_name, '')), v_q) > 0
        or strpos(lower(coalesce(r.guard_code, '')), v_q) > 0
        or strpos(lower(coalesce(r.detachment_name, '')), v_q) > 0
  ),
  kinds(category, kind) as (values
    ('attendance', 'unmanned'), ('attendance', 'late_start'), ('attendance', 'missing_end'), ('attendance', 'seven_day'), ('attendance', 'two_off'),
    ('uir', 'lacking'), ('uir', 'for_revision'), ('uir', 'rejected'),
    ('inspection', 'haircut'), ('inspection', 'uniform'), ('inspection', 'bearing'), ('inspection', 'attitude'),
    ('inspection', 'logbook'), ('inspection', 'sec_procedures')),
  cnt as (
    select k.category, k.kind, count(f.row_uid) as n
      from kinds k left join f on f.category = k.category and f.kind = k.kind
     group by k.category, k.kind
  ),
  -- leaderboards: per category, for '*' (all kinds) and each kind; guards without a resolved id are not tallied
  lkeys as (
    select k.category, k.kind as kind_key from kinds k
    union all
    select distinct k.category, '*' from kinds k
  ),
  lk as (
    select f.category, kk.kind_key, f.guard_id, count(*) as n,
           (array_agg(jsonb_build_array(f.guard_name, f.guard_code, f.detachment_name)
                      order by f.row_date desc, f.row_at desc nulls last, f.row_uid))[1] as info
      from f
     cross join lateral (values (f.kind), ('*')) kk(kind_key)
     where f.guard_id is not null
     group by f.category, kk.kind_key, f.guard_id
  ),
  lr as (
    select lk.*,
           row_number() over (partition by lk.category, lk.kind_key order by lk.n desc, coalesce(lk.info->>0, '') asc, lk.guard_id asc) as rn,
           count(*) over (partition by lk.category, lk.kind_key) as gc
      from lk
  ),
  lo as (
    select k.category, k.kind_key,
           jsonb_build_object(
             'guard_count', coalesce(max(lr.gc), 0),
             'top', coalesce(jsonb_agg(jsonb_build_object('guard_id', lr.guard_id, 'name', lr.info->0, 'code', lr.info->1,
                                                          'det', lr.info->2, 'count', lr.n) order by lr.rn)
                             filter (where lr.rn <= 100), '[]'::jsonb)) as obj
      from lkeys k left join lr on lr.category = k.category and lr.kind_key = k.kind_key
     group by k.category, k.kind_key
  ),
  -- duty warnings: independent of period / search / guard filter, enriched
  sa as (
    select distinct on (ds.detachment_id) ds.detachment_id as det_id, coalesce(e.full_name, '(unnamed SA)') as sa_name
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
     where e.employee_type = 'sa' and ds.detachment_id = any(p_detachment_ids)
     order by ds.detachment_id, coalesce(e.full_name, '(unnamed SA)'), e.id
  ),
  dw as (
    select s.guard_id, case when e.id is not null then coalesce(e.full_name, '') else '(unknown)' end as gname,
           e.guard_code as gcode, s.detachment_id, coalesce(d.name, '') as dname, sa.sa_name,
           s.current_duty_streak::int as streak, s.latest_work_date, s.shift, s.streak_bounded, s.streak_start_evidence
      from public.get_current_duty_streaks(p_detachment_ids, null, 5, null, null, null) s
      left join public.employees e on e.id = s.guard_id
      left join public.detachments d on d.id = s.detachment_id
      left join sa on sa.det_id = s.detachment_id
     where s.current_duty_streak in (5, 6)
  ),
  -- requested pages
  pg as (
    select x.key as category,
           nullif(x.value->>'kind', '') as kind,
           greatest(0, coalesce((x.value->>'offset')::int, 0)) as off_n,
           greatest(1, least(5000, coalesce((x.value->>'limit')::int, 10))) as lim_n,
           coalesce(jsonb_typeof(x.value->'after') = 'object', false) as has_after,
           (x.value->'after'->>'row_date')::date as a_d,
           nullif(x.value->'after'->>'row_at', '')::timestamptz as a_at,
           x.value->'after'->>'row_uid' as a_uid
      from jsonb_each(case when jsonb_typeof(p_pages) = 'object' then p_pages else '{}'::jsonb end) x
     where x.key in ('attendance', 'uir', 'inspection') and jsonb_typeof(x.value) = 'object'
  ),
  pages as (
    select p.category,
           jsonb_build_object(
             'total', (select count(*) from f where f.category = p.category and (p.kind is null or f.kind = p.kind)),
             'rows', coalesce((
               select jsonb_agg(to_jsonb(q) - 'rn' order by q.rn)
                 from (select f.*,
                              row_number() over (order by f.row_date desc, f.row_at desc nulls last, f.row_uid asc) as rn
                         from f
                        where f.category = p.category
                          and (p.kind is null or f.kind = p.kind)
                          -- keyset: strictly after the cursor in (row_date DESC, row_at DESC NULLS LAST, row_uid ASC) order
                          and (not p.has_after
                               or f.row_date < p.a_d
                               or (f.row_date = p.a_d
                                   and ((p.a_at is not null
                                         and (f.row_at < p.a_at
                                              or (f.row_at = p.a_at and f.row_uid > p.a_uid)
                                              or f.row_at is null))
                                        or (p.a_at is null and f.row_at is null and f.row_uid > p.a_uid))))
                        order by f.row_date desc, f.row_at desc nulls last, f.row_uid asc
                        offset (case when p.has_after then 0 else p.off_n end)
                        limit p.lim_n) q), '[]'::jsonb)) as obj
      from pg p
  )
  select jsonb_build_object(
    'totals', jsonb_build_object(
      'attendance', (select count(*) from f where f.category = 'attendance'),
      'uir',        (select count(*) from f where f.category = 'uir'),
      'inspection', (select count(*) from f where f.category = 'inspection')),
    'kind_counts', (select jsonb_object_agg(c.category, c.o)
                      from (select cnt.category, jsonb_object_agg(cnt.kind, cnt.n) as o from cnt group by cnt.category) c),
    'leaders', (select jsonb_object_agg(l.category, l.o)
                  from (select lo.category, jsonb_object_agg(lo.kind_key, lo.obj) as o from lo group by lo.category) l),
    'duty_warnings', coalesce((
      select jsonb_agg(jsonb_build_object(
               'guard_id', dw.guard_id, 'guard_name', dw.gname, 'guard_code', dw.gcode,
               'detachment_id', dw.detachment_id, 'detachment_name', dw.dname, 'sa_name', dw.sa_name,
               'current_streak', dw.streak, 'latest_work_date', dw.latest_work_date, 'shift', dw.shift,
               'streak_bounded', dw.streak_bounded, 'streak_start_evidence', to_jsonb(dw.streak_start_evidence),
               'action_key', 'warning:duty:' || dw.guard_id::text || ':' || to_char(dw.latest_work_date, 'YYYY-MM-DD'))
             order by dw.streak desc, dw.gname asc, dw.guard_id asc)
        from dw), '[]'::jsonb),
    'pages', coalesce((select jsonb_object_agg(pages.category, pages.obj) from pages), '{}'::jsonb))
  );
  return v_result;
end;
$function$;

-- ---------------------------------------------------------------------------
-- 5. non_compliance_actions: action histories, scoped by key AND detachment (legacy keys omit the detachment, so the same key can
--    exist at two stores). RLS on deviation_actions / profiles decides what each viewer sees (as the loader's direct reads).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.non_compliance_actions(p_keys text[], p_detachment_ids uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
begin
  if not (public.is_active_user() and ((SELECT public.is_admin_tier())
          or exists (select 1 from public.profiles p where p.id = auth.uid() and p.roles && array['supervisor', 'sa']::text[]))) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  if coalesce(cardinality(p_keys), 0) > 2000 then
    raise exception 'Too many keys (max 2000)' using errcode = '22023';
  end if;

  return coalesce((
    select jsonb_object_agg(t.deviation_key, t.arr)
      from (select a.deviation_key,
                   jsonb_agg(jsonb_build_object(
                     'id', a.id, 'action_type', a.action_type, 'reason', a.reason,
                     'submitted_by_name', coalesce(pr.full_name, '(unknown)'), 'submitted_at', a.submitted_at)
                     order by a.submitted_at desc, a.id) as arr
              from public.deviation_actions a
              left join public.profiles pr on pr.id = a.submitted_by
             where a.deviation_key = any(p_keys)
               and a.detachment_id = any(p_detachment_ids)
             group by a.deviation_key) t
  ), '{}'::jsonb);
end;
$function$;

-- ---------------------------------------------------------------------------
-- 6. non_compliance_earliest: a LOWER BOUND of every normalized row_date for these detachments (the "All" chip start).
--    Each source's earliest timestamp contributes the earlier of its UTC and PHT date (late starts are dated in UTC, inspections in
--    PHT, ...). A bound, not the exact first deviation: it ignores the per-kind filters so it can use the (detachment, date) indexes
--    with one probe per detachment. NULL when none.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.non_compliance_earliest(p_detachment_ids uuid[], p_client_kind text)
 RETURNS date
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
declare
  v_result date;
begin
  if not (public.is_active_user() and ((SELECT public.is_admin_tier())
          or exists (select 1 from public.profiles p where p.id = auth.uid() and p.roles && array['supervisor', 'sa']::text[]))) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;

  select min(x.d) into v_result
    from (
      -- unmanned reviews
      select (select u.work_date from public.unmanned_post_reviews u
               where u.detachment_id = det and u.review_status = 'approved' order by u.work_date limit 1) as d
        from unnest(coalesce(p_detachment_ids, '{}'::uuid[])) as t(det)
      union all
      -- DTR cells (missing-end incidents and streak rows)
      select (select e.work_date from public.dtr_entries e where e.detachment_id = det order by e.work_date limit 1)
        from unnest(coalesce(p_detachment_ids, '{}'::uuid[])) as t(det)
      union all
      -- sound-offs (late starts, UTC date; UIR-lacking, PHT date)
      select (select least((s.submitted_at at time zone 'UTC')::date, (s.submitted_at at time zone 'Asia/Manila')::date)
                from public.guard_soundoffs s where s.detachment_id = det order by s.submitted_at limit 1)
        from unnest(coalesce(p_detachment_ids, '{}'::uuid[])) as t(det)
      union all
      -- UIRs (for_revision / rejected, PHT date)
      select (select least((u.incident_date at time zone 'UTC')::date, (u.incident_date at time zone 'Asia/Manila')::date)
                from public.guard_uirs u where u.detachment_id = det and u.deleted_at is null order by u.incident_date limit 1)
        from unnest(coalesce(p_detachment_ids, '{}'::uuid[])) as t(det)
      union all
      -- inspections of this client (PHT date)
      select least((min(i.submitted_at) at time zone 'UTC')::date, (min(i.submitted_at) at time zone 'Asia/Manila')::date)
        from public.v_inspection_deviations i
       where i.client_kind = p_client_kind and i.detachment_id = any(coalesce(p_detachment_ids, '{}'::uuid[]))
    ) x;
  return v_result;
end;
$function$;

-- ---------------------------------------------------------------------------
-- 7. Grants (born closed; h28): authenticated + service_role only.
-- ---------------------------------------------------------------------------
-- definer-grant-ok: all five functions are SECURITY INVOKER, not DEFINER; the revoke/grant below is the explicit grant h28 asks for.
REVOKE EXECUTE ON FUNCTION public.inspection_guard_name_match(text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.non_compliance_rows(uuid[], date, date, text, uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.non_compliance_view(uuid[], date, date, text, uuid, text, jsonb) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.non_compliance_actions(text[], uuid[]) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.non_compliance_earliest(uuid[], text) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.inspection_guard_name_match(text) TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.non_compliance_rows(uuid[], date, date, text, uuid) TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.non_compliance_view(uuid[], date, date, text, uuid, text, jsonb) TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.non_compliance_actions(text[], uuid[]) TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.non_compliance_earliest(uuid[], text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 8. Verification. Asserts on pg_catalog only (replay-safe from zero; no row ids, no data reads).
-- ---------------------------------------------------------------------------
DO $verify$
DECLARE
  fn      text;
  v_oid   oid;
  v_last  text;
  v_opts  text[];
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.inspection_guard_name_match(text)',
    'public.non_compliance_rows(uuid[], date, date, text, uuid)',
    'public.non_compliance_view(uuid[], date, date, text, uuid, text, jsonb)',
    'public.non_compliance_actions(text[], uuid[])',
    'public.non_compliance_earliest(uuid[], text)'
  ] LOOP
    v_oid := fn::regprocedure::oid;
    IF has_function_privilege('anon', v_oid, 'execute') THEN
      RAISE EXCEPTION 'anon can execute %', fn;
    END IF;
    IF NOT has_function_privilege('authenticated', v_oid, 'execute')
       OR NOT has_function_privilege('service_role', v_oid, 'execute') THEN
      RAISE EXCEPTION 'authenticated / service_role cannot execute %', fn;
    END IF;
    IF (SELECT p.prosecdef OR p.provolatile <> 's' OR NOT (coalesce(p.proconfig, '{}') @> ARRAY['search_path=public'])
          FROM pg_proc p WHERE p.oid = v_oid) THEN
      RAISE EXCEPTION '% must be SECURITY INVOKER, STABLE, search_path public', fn;
    END IF;
  END LOOP;

  IF (SELECT prorows FROM pg_proc WHERE oid = 'public.non_compliance_rows(uuid[], date, date, text, uuid)'::regprocedure::oid) <> 40000 THEN
    RAISE EXCEPTION 'non_compliance_rows must declare ROWS 40000';
  END IF;

  SELECT c.reloptions INTO v_opts FROM pg_class c WHERE c.oid = 'public.v_dtr_noncompliance_incidents'::regclass;
  IF NOT (coalesce(v_opts, '{}') @> ARRAY['security_invoker=true']) THEN
    RAISE EXCEPTION 'v_dtr_noncompliance_incidents lost security_invoker = true';
  END IF;
  IF has_table_privilege('anon', 'public.v_dtr_noncompliance_incidents', 'select')
     OR NOT has_table_privilege('authenticated', 'public.v_dtr_noncompliance_incidents', 'select') THEN
    RAISE EXCEPTION 'v_dtr_noncompliance_incidents grants changed (authenticated SELECT only, anon nothing)';
  END IF;
  SELECT a.attname::text INTO v_last FROM pg_attribute a
   WHERE a.attrelid = 'public.v_dtr_noncompliance_incidents'::regclass AND a.attnum > 0 AND NOT a.attisdropped
   ORDER BY a.attnum DESC LIMIT 1;
  IF v_last IS DISTINCT FROM 'source_id' THEN
    RAISE EXCEPTION 'v_dtr_noncompliance_incidents: source_id must be the last column (found %)', v_last;
  END IF;

  RAISE NOTICE 'non_compliance_view: 5 INVOKER functions granted to authenticated + service_role only; incidents view has source_id last with security_invoker intact';
END
$verify$;
