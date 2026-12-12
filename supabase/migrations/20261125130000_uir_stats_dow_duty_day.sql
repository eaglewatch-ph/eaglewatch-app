-- uir_stats: the guard-day figures follow the DUTY weekday when `dow` is set (issue #2010), and "below two a day" follows the duty day.
--
-- Bug (#2010). With `dow` set, inp_gd (the incidents per guard-day, 20261122110200) took its rows from uir_stats_base(p) and from the
-- next-morning uir_stats_base(p + {from,to = to_d + 1}); both pass the caller's `dow`, which uir_stats_base applies to the INCIDENT's
-- Manila weekday. The guard-days themselves (gd_rows) are cut by isodow(report_date), the DUTY day. So with ?dow=3 a Wednesday night
-- shift's UIRs filed Thursday 02:00 (incident weekday 4) were lost (Wednesday showed 0 of 2), and the Tuesday night's UIRs (filed
-- Wednesday 02:00, incident weekday 3) came back, moved to Tuesday, and were then dropped by the duty-date join.
-- Fix. inp_gd is now three arms: the period's rows as before when `dow` is unset; the period read WITHOUT `dow` when it is set; and the
-- next-morning rows (also without `dow`). The weekday cut moves to the duty date. With `dow` unset `p - 'dow'` is `p`, so the result is
-- byte-for-byte what it was. Every other metric (daily series, heatmap, KPIs, people) keeps the incident weekday.
--
-- F2 (same symptom). g_all ("below two a day", n < 2 * gd) took n from the incident-cut rows but gd from duty days. It now also carries
-- n_duty = the guard's sum(inp_gd.n) (duty-day attributed, period- and dow-aware), and every place that divides or compares n with gd
-- reads n_duty: the below_2 filter, its order and its per_duty_day, and per_duty_day on most_filed / most_rejected (so one guard shows
-- one rate on every tab). n / rejected / with_photo stay the incident-cut display figures, so rejected <= n still holds.
--
-- Same anchored in-place edit pattern as 20260928130000 / 20261122110200 (uir_stats is ~850 lines, never restated). Each edit is in one
-- of three states: its anchor is in the live body (replace), its replacement is already there (skip), or neither (raise). Every
-- semantic postcondition runs on EVERY success path, the already-final one included. The header restates every SET (CREATE OR REPLACE
-- replaces the whole proconfig, h33) and the pin block + grants below run on every path (h28, h33).

do $rebuild$
declare
  v_src text;
  v_changed boolean := false;

  -- Edit 1: inp_gd (anchor = the whole 20261122110200 block, comment lines included).
  c_inp_old constant text := $e1o$  -- NIGHT SHIFT: counted by DUTY day (public.v_uir_duty_day), not the incident's own Manila date, so a UIR
  -- filed at 02:00 after a night shift counts for that shift. `incident_day` is kept as the alias the
  -- gd join below reads. Only this CTE changes; the daily series and heatmap stay on the incident date.
  -- Window edge: inp stops at the period's last incident day, so the NEXT morning's UIRs (which belong to the last
  -- day's night shift) come from a second uir_stats_base call for that one day (same filters); the duty-date bounds
  -- then keep exactly the rows that count for a day inside the period. That second arm runs on the INCIDENT basis only
  -- (the basis uir_stats_base cuts by incident date): on 'submitted' / 'decided' the cohort is already the period's
  -- submissions / decisions, so a UIR submitted or decided the day after the period must not join it.
  inp_gd as (
    select x.guard_id, x.duty_date as incident_day, count(*)::int as n
    from (
      select i.guard_id, dd.duty_date
      from inp i
      join public.v_uir_duty_day dd on dd.uir_id = i.id
      union all
      select b.guard_id, dd.duty_date
      from public.uir_stats_base(p || jsonb_build_object('from', (v_to_d + 1)::text, 'to', (v_to_d + 1)::text)) b
      join public.v_uir_duty_day dd on dd.uir_id = b.id
      where v_basis not in ('submitted', 'decided')
    ) x
    where x.guard_id is not null and x.duty_date between v_from_d and v_to_d
    group by 1, 2
  ),
$e1o$;
  c_inp_new constant text := $e1n$  -- NIGHT SHIFT: counted by DUTY day (public.v_uir_duty_day), not the incident's own Manila date, so a UIR
  -- filed at 02:00 after a night shift counts for that shift. `incident_day` is kept as the alias the
  -- gd join below reads. Only this CTE changes; the daily series and heatmap stay on the incident date.
  -- WEEKDAY (#2010): uir_stats_base cuts `dow` by the INCIDENT weekday but a guard-day is a DUTY day, so with `dow` set the period is
  -- read without it and the duty days on that weekday are kept below. Exactly one of the first two arms runs per call (v_dow is
  -- constant and the function is pinned to force_custom_plan, so the dead arm folds to a One-Time Filter: false).
  -- Window edge: the period's rows stop at its last incident day, so the NEXT morning's UIRs (which belong to the last
  -- day's night shift) come from a third read of uir_stats_base for that one day (same filters, no `dow`); the duty-date bounds
  -- then keep exactly the rows that count for a day inside the period. That arm runs on the INCIDENT basis only
  -- (the basis uir_stats_base cuts by incident date): on 'submitted' / 'decided' the cohort is already the period's
  -- submissions / decisions, so a UIR submitted or decided the day after the period must not join it.
  inp_gd as (
    select x.guard_id, x.duty_date as incident_day, count(*)::int as n
    from (
      -- No weekday filter: the period's rows, as before.
      select i.guard_id, dd.duty_date
      from inp i
      join public.v_uir_duty_day dd on dd.uir_id = i.id
      where v_dow is null
      union all
      -- Weekday filter: read the period without `dow` and keep the duty days on that weekday (below).
      select b.guard_id, dd.duty_date
      from public.uir_stats_base(p - 'dow') b
      join public.v_uir_duty_day dd on dd.uir_id = b.id
      where v_dow is not null
      union all
      -- Window edge: the morning after the period's last day, incident basis only (without `dow` too).
      select b.guard_id, dd.duty_date
      from public.uir_stats_base((p - 'dow') || jsonb_build_object('from', (v_to_d + 1)::text, 'to', (v_to_d + 1)::text)) b
      join public.v_uir_duty_day dd on dd.uir_id = b.id
      where v_basis not in ('submitted', 'decided')
    ) x
    where x.guard_id is not null
      and x.duty_date between v_from_d and v_to_d
      and (v_dow is null or extract(isodow from x.duty_date)::int = v_dow)
    group by 1, 2
  ),
$e1n$;

  -- Edit 2: g_all gains n_duty.
  c_gall_old constant text := $e2o$  g_all as (
    select g.guard_id,
           count(*)::int as gd,
           coalesce(c.n, 0)::int as n,
           coalesce(c.rejected, 0)::int as rejected,
           coalesce(c.with_photo, 0)::int as with_photo
    from gd g
    left join (
      select guard_id, count(*) n,
             count(*) filter (where review_status = 'rejected') rejected,
             count(*) filter (where has_photo) with_photo
      from inp group by 1) c on c.guard_id = g.guard_id
    group by g.guard_id, c.n, c.rejected, c.with_photo
  ),
$e2o$;
  c_gall_new constant text := $e2n$  g_all as (
    select g.guard_id,
           count(*)::int as gd,
           coalesce(c.n, 0)::int as n,
           -- Duty-day attributed count (inp_gd): the figure to compare with gd. n above is the incident-cut display figure.
           coalesce(cd.n_duty, 0)::int as n_duty,
           coalesce(c.rejected, 0)::int as rejected,
           coalesce(c.with_photo, 0)::int as with_photo
    from gd g
    left join (
      select guard_id, count(*) n,
             count(*) filter (where review_status = 'rejected') rejected,
             count(*) filter (where has_photo) with_photo
      from inp group by 1) c on c.guard_id = g.guard_id
    left join (select guard_id, sum(n)::int as n_duty from inp_gd group by 1) cd on cd.guard_id = g.guard_id
    group by g.guard_id, c.n, c.rejected, c.with_photo, cd.n_duty
  ),
$e2n$;

  -- Edit 3: per_duty_day on most_filed / most_rejected (the same text twice).
  c_pdd_old constant text := $e3o$'per_duty_day', case when coalesce(a.gd, 0) = 0 then null else round((t.n::numeric / a.gd), 2) end)$e3o$;
  c_pdd_new constant text := $e3n$'per_duty_day', case when coalesce(a.gd, 0) = 0 then null else round((a.n_duty::numeric / a.gd), 2) end)$e3n$;

  -- Edit 4: below_2.
  c_b2_old constant text := $e4o$            'per_duty_day', round((t.n::numeric / t.gd), 2))
          order by (t.n::numeric / t.gd), t.gd desc), '[]'::jsonb)
        from (select * from g_all where gd >= 5 and n < 2 * gd order by (n::numeric / gd), gd desc limit 10) t$e4o$;
  c_b2_new constant text := $e4n$            'per_duty_day', round((t.n_duty::numeric / t.gd), 2))
          order by (t.n_duty::numeric / t.gd), t.gd desc), '[]'::jsonb)
        from (select * from g_all where gd >= 5 and n_duty < 2 * gd order by (n_duty::numeric / gd), gd desc limit 10) t$e4n$;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'uir_stats' and p.pronargs = 1;
  if v_src is null then
    raise exception 'uir_stats does not exist — this migration edits it, it does not create it';
  end if;

  -- Edit 1
  if position(c_inp_old in v_src) > 0 then
    v_src := replace(v_src, c_inp_old, c_inp_new);
    v_changed := true;
  elsif position(c_inp_new in v_src) = 0 then
    raise exception 'uir_stats: neither the 20261122110200 inp_gd block nor this migration''s replacement is in the live body — restore the former or edit by hand, then re-run';
  end if;
  -- Edit 2
  if position(c_gall_old in v_src) > 0 then
    v_src := replace(v_src, c_gall_old, c_gall_new);
    v_changed := true;
  elsif position(c_gall_new in v_src) = 0 then
    raise exception 'uir_stats: neither the g_all anchor nor its n_duty replacement is in the live body';
  end if;
  -- Edit 3
  if position(c_pdd_old in v_src) > 0 then
    v_src := replace(v_src, c_pdd_old, c_pdd_new);
    v_changed := true;
  elsif position(c_pdd_new in v_src) = 0 then
    raise exception 'uir_stats: neither the per_duty_day anchor (most_filed / most_rejected) nor its n_duty replacement is in the live body';
  end if;
  -- Edit 4
  if position(c_b2_old in v_src) > 0 then
    v_src := replace(v_src, c_b2_old, c_b2_new);
    v_changed := true;
  elsif position(c_b2_new in v_src) = 0 then
    raise exception 'uir_stats: neither the below_2 anchor nor its n_duty replacement is in the live body';
  end if;

  -- Postconditions, on EVERY success path (the text about to be installed, or the already-final live text).
  -- inp_gd: the three arms with their gates, the duty-date bounds and the weekday cut on the duty date.
  if position('join public.v_uir_duty_day dd on dd.uir_id = i.id
      where v_dow is null' in v_src) = 0 then
    raise exception 'uir_stats: the no-dow arm of inp_gd (v_dow is null gate) is missing';
  end if;
  if position('from public.uir_stats_base(p - ''dow'') b
      join public.v_uir_duty_day dd on dd.uir_id = b.id
      where v_dow is not null' in v_src) = 0 then
    raise exception 'uir_stats: the dow arm of inp_gd (uir_stats_base(p - dow), v_dow is not null gate) is missing';
  end if;
  if position('uir_stats_base((p - ''dow'') || jsonb_build_object(''from'', (v_to_d + 1)::text, ''to'', (v_to_d + 1)::text)) b
      join public.v_uir_duty_day dd on dd.uir_id = b.id
      where v_basis not in (''submitted'', ''decided'')' in v_src) = 0 then
    raise exception 'uir_stats: the next-day arm of inp_gd lost its incident-basis gate or its p - dow argument';
  end if;
  if position('x.duty_date between v_from_d and v_to_d' in v_src) = 0
     or position('extract(isodow from x.duty_date)::int = v_dow' in v_src) = 0 then
    raise exception 'uir_stats: the duty-date bounds or the duty-weekday cut of inp_gd are missing';
  end if;
  if position('uir_stats_base(p || jsonb_build_object(''from'', (v_to_d + 1)::text' in v_src) > 0 then
    raise exception 'uir_stats: the old next-day arm (passing the caller''s dow) is still in the body';
  end if;
  -- consumers of inp_gd / gd
  if position('gd_sa_counts' in v_src) = 0 or position('inp_gd c on c.guard_id = r.guard_id' in v_src) = 0 then
    raise exception 'uir_stats: the guard-day consumers of inp_gd went missing';
  end if;
  -- g_all and every n-vs-gd comparison on n_duty
  if position('coalesce(cd.n_duty, 0)::int as n_duty' in v_src) = 0
     or position('from inp_gd group by 1) cd on cd.guard_id = g.guard_id' in v_src) = 0 then
    raise exception 'uir_stats: g_all does not carry n_duty';
  end if;
  if position('where gd >= 5 and n_duty < 2 * gd order by (n_duty::numeric / gd), gd desc limit 10' in v_src) = 0
     or position('round((t.n_duty::numeric / t.gd), 2)' in v_src) = 0
     or position('n < 2 * gd' in v_src) > 0 or position('t.n::numeric / t.gd' in v_src) > 0 then
    raise exception 'uir_stats: below_2 still compares the incident-cut n with gd';
  end if;
  if (length(v_src) - length(replace(v_src, c_pdd_new, ''))) / length(c_pdd_new) <> 2
     or position(c_pdd_old in v_src) > 0 then
    raise exception 'uir_stats: per_duty_day on most_filed / most_rejected is not on n_duty (expected exactly two sites)';
  end if;

  if not v_changed then
    raise notice 'uir_stats: weekday-by-duty-day and n_duty edits already final, nothing rewritten (postconditions re-asserted)';
  else
    execute $head$create or replace function public.uir_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'$head$ || ' as ' || quote_literal(v_src);
  end if;
end;
$rebuild$;

-- The live half of the pin (the pattern of 20260907230000 / 20260930120000); runs on every path.
do $pins$
declare
  v_cfg text[];
  v_def pg_proc%rowtype;
begin
  select * into v_def from pg_proc p where p.oid = 'public.uir_stats(jsonb)'::regprocedure;
  v_cfg := v_def.proconfig;
  if v_cfg is null or not ('plan_cache_mode=force_custom_plan' = any(v_cfg)) then
    raise exception 'uir_stats did not keep plan_cache_mode=force_custom_plan (proconfig=%)', v_cfg;
  end if;
  if not ('search_path=public' = any(v_cfg)) then
    raise exception 'uir_stats lost its search_path pin (proconfig=%)', v_cfg;
  end if;
  if v_def.prosecdef or v_def.provolatile <> 's' or v_def.prolang <> (select oid from pg_language where lanname = 'plpgsql') then
    raise exception 'uir_stats is not language plpgsql stable security invoker';
  end if;
end;
$pins$;

revoke execute on function public.uir_stats(jsonb) from public, anon;
grant execute on function public.uir_stats(jsonb) to authenticated, service_role;

do $grants$
begin
  if has_function_privilege('anon', 'public.uir_stats(jsonb)', 'execute')
     or not has_function_privilege('authenticated', 'public.uir_stats(jsonb)', 'execute')
     or not has_function_privilege('service_role', 'public.uir_stats(jsonb)', 'execute') then
    raise exception 'uir_stats grants are not authenticated + service_role only';
  end if;
end;
$grants$;
