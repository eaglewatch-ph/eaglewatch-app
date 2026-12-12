-- Night-shift UIRs after midnight count toward the shift (owner decision 2026-11-13).
--
-- Rule, in ONE place (v_uir_duty_day below): a UIR whose Manila incident time is before 08:00 counts for the PREVIOUS
-- Manila day when the same guard has a night-shift ('NS') duty row on that previous day; otherwise it counts for its
-- own Manila date. This changes which DAY a UIR counts for (attribution), never the 2-a-day threshold, so every screen
-- that counts UIRs per duty day agrees:
--   * v_uir_shortfall_daily (and v_uir_deviations, which reads it) -- restated below to read v_uir_duty_day.
--   * uir_stats's guard-day tallies (guard_days / guard_days_ge2 / the per-SA counts) -- ONLY the inp_gd CTE changes.
-- Duty rows = v_uir_guard_attendance (live start sound-offs OR confirmed DTR attendance), the same evidence that
-- creates the guard-day in the first place.
--
-- 1. v_uir_duty_day (security_invoker, SELECT-only grants like its peers). One row per guard_uirs row, deleted ones
--    included (deleted_at is exposed; every reader filters it like it filters guard_uirs).
-- 2. v_uir_shortfall_daily: same 11 columns / order / types as 20261009150000 (CREATE OR REPLACE VIEW requires it);
--    only the uir_counts CTE changes. security_invoker restated (a replace resets unlisted reloptions), grants repeated.
-- 3. uir_stats: the body is ~850 lines and is never restated. ONE anchored in-place edit (the pattern of
--    20260928130000 / 20260930120000): the inp_gd CTE (incidents per guard per day) reads v_uir_duty_day.duty_date
--    instead of inp.incident_day. The window edge needs one more input: inp (uir_stats_base(p)) already cuts rows off by
--    incident date, so a night shift on the period's LAST day loses its 00:00-07:59 UIRs of the following morning. inp_gd
--    therefore also reads uir_stats_base for the single day after the period (same filters, from = to = to_d + 1) and keeps
--    only rows whose duty date lies inside the period; rows of inp whose duty date is the day before the period (morning
--    UIRs after a night shift that started before the window) are dropped the same way. Incident-date filtering of every
--    other metric is untouched. uir_stats is NOT generated (no generator in scripts/); the history is a chain of
--    anchored edits. Every SET (search_path, plan_cache_mode = force_custom_plan) is restated in the header and
--    asserted afterwards (CREATE OR REPLACE replaces the whole proconfig array, h33), grants repeated (h28).
--    The other incident_day uses in uir_stats (daily series, heatmap) stay on the incident's own Manila date.

create or replace view public.v_uir_duty_day
with (security_invoker = true) as
select u.id as uir_id,
       u.guard_id,
       case
         when extract(hour from (u.incident_date at time zone 'Asia/Manila')) < 8
          and exists (
            select 1
            from public.v_uir_guard_attendance a
            where a.guard_id = u.guard_id
              and a.shift = 'NS'
              and a.report_date = (u.incident_date at time zone 'Asia/Manila')::date - 1
          )
         then (u.incident_date at time zone 'Asia/Manila')::date - 1
         else (u.incident_date at time zone 'Asia/Manila')::date
       end as duty_date,
       u.deleted_at
from public.guard_uirs u;

revoke all on public.v_uir_duty_day from public, anon;
grant select on public.v_uir_duty_day to authenticated, service_role;
comment on view public.v_uir_duty_day is
  'The duty day a UIR counts for: a UIR before 08:00 Manila counts for the previous day when the guard has an NS duty row then, else its own Manila date. The one place the night-shift attribution rule lives.';

create or replace view public.v_uir_shortfall_daily
with (security_invoker = true) as
WITH starts AS (
  select guard_id, store_id, detachment_id, shift, report_date
  from public.v_uir_guard_attendance
), uir_counts AS (
         SELECT dd.guard_id,
            dd.duty_date AS report_date,
            count(*)::integer AS uir_count
           FROM public.v_uir_duty_day dd
          WHERE dd.deleted_at IS NULL
          GROUP BY dd.guard_id, dd.duty_date
        )
 SELECT DISTINCT s.guard_id,
    e.full_name,
    e.guard_code,
    s.detachment_id,
    d.name AS detachment_name,
    s.store_id,
    st.name AS store_name,
    s.report_date,
    COALESCE(uc.uir_count, 0) AS uir_count,
    s.shift,
    COALESCE(st.client_id, sd.client_id, d.client_id) AS client_id
   FROM starts s
     LEFT JOIN uir_counts uc ON uc.guard_id = s.guard_id AND uc.report_date = s.report_date
     LEFT JOIN employees e ON e.id = s.guard_id
     LEFT JOIN detachments d ON d.id = s.detachment_id
     LEFT JOIN stores st ON st.id = s.store_id
     LEFT JOIN detachments sd ON sd.id = st.detachment_id;
revoke all on public.v_uir_shortfall_daily from public, anon;
grant select on public.v_uir_shortfall_daily to authenticated, service_role;

do $rebuild$
declare
  v_src text;

  c_anchor constant text := $a1$  inp_gd as (
    select guard_id, incident_day, count(*)::int as n
    from inp where guard_id is not null group by 1, 2
  ),
$a1$;
  c_edit constant text := $e1$  -- NIGHT SHIFT: counted by DUTY day (public.v_uir_duty_day), not the incident's own Manila date, so a UIR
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
$e1$;
  -- Markers unique to the FINAL body (the incident-basis gate on the second arm AND the duty-date bounds). The
  -- duty-day view alone is not enough: the first revision of this CTE read it too, without the gate.
  c_gate constant text := $g1$where v_basis not in ('submitted', 'decided')$g1$;
  c_bounds constant text := $g2$x.duty_date between v_from_d and v_to_d$g2$;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'uir_stats' and p.pronargs = 1;
  if v_src is null then
    raise exception 'uir_stats does not exist — this migration edits it, it does not create it';
  end if;

  if position(c_anchor in v_src) > 0 then
    v_src := replace(v_src, c_anchor, c_edit);
  elsif position(c_gate in v_src) > 0 and position(c_bounds in v_src) > 0 then
    raise notice 'uir_stats: guard-day attribution already final (incident-basis window edge), nothing rewritten';
    return;
  elsif position('v_uir_duty_day' in v_src) > 0 then
    raise exception 'uir_stats: inp_gd reads v_uir_duty_day but is not the final revision (no incident-basis gate on the next-day arm) — restore the pre-attribution inp_gd text, or edit the CTE by hand, then re-run';
  else
    raise exception 'uir_stats: the inp_gd anchor is not in the live body — regenerate the edit rather than forcing it';
  end if;

  -- Postconditions on the text about to be installed.
  if position('join public.v_uir_duty_day dd on dd.uir_id = i.id' in v_src) = 0
     or position(c_bounds in v_src) = 0 or position(c_gate in v_src) = 0 then
    raise exception 'uir_stats: the duty-day join did not land';
  end if;
  if position('gd_sa_counts' in v_src) = 0 or position('inp_gd c on c.guard_id = r.guard_id' in v_src) = 0 then
    raise exception 'uir_stats: the guard-day consumers of inp_gd went missing';
  end if;

  execute $head$create or replace function public.uir_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'$head$ || ' as ' || quote_literal(v_src);
end;
$rebuild$;

-- The live half of the pin (the pattern of 20260907230000 / 20260930120000).
do $pins$
declare
  v_cfg text[];
begin
  select p.proconfig into v_cfg from pg_proc p
   where p.oid = 'public.uir_stats(jsonb)'::regprocedure;
  if v_cfg is null or not ('plan_cache_mode=force_custom_plan' = any(v_cfg)) then
    raise exception 'uir_stats did not keep plan_cache_mode=force_custom_plan (proconfig=%)', v_cfg;
  end if;
  if not ('search_path=public' = any(v_cfg)) then
    raise exception 'uir_stats lost its search_path pin (proconfig=%)', v_cfg;
  end if;
end;
$pins$;

revoke execute on function public.uir_stats(jsonb) from public, anon;
grant execute on function public.uir_stats(jsonb) to authenticated, service_role;
