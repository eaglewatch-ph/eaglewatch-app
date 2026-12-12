-- ci_stats loses the holidays feature (owner decision 2026-09-28: holidays do not
-- matter to the business; the whole feature is removed).
--
-- public.holidays was never filled on prod (0 rows), so every figure this removes was
-- always the empty case. The app stopped reading them in #1224; this migration stops
-- building them so 20260928130200 can drop the table.
--
-- Removed from the live body, by anchored in-place edits (pattern of 20260918190000):
--   1. 'holidays' AND 'markers' from v_known. markers carried only `holidays` since
--      20260918190000 took go_lives out, so the whole key goes.
--   2. the `hol` CTE.
--   3. the 'holidays' output (holiday vs other-day rate).
--   4. the 'markers' output. It was the LAST argument of the result's
--      jsonb_build_object, so `quality`… `data_quality`'s `end,` loses its comma.
--
-- lint:stats-keys reads the FIRST `v_known` list in the newest migration that defines
-- ci_stats, so the edit constant carrying the NEW list is declared before its anchor.
--
-- Replays from zero cleanly: function body only, no rows touched. CREATE OR REPLACE
-- keeps the grants; every SET is restated.

do $rebuild$
declare
  v_src     text;
  v_changed boolean := false;
  -- 🚨 format() on every append — see 20260918190000.
  problems  text[] := '{}';
  anchors   text[];
  edits     text[];

  -- Edit 1 (the NEW list first — see header).
  c_keys_edit constant text := $e1$  v_known constant text[] := array[
    'meta','kpis','guard_days','headlines','stage_split','series_stage','series_risk',
    'series_type','series_type_all','series_area','series_client','type_totals','crit_hist',
    'agency_hist','guard_hist','crit_by_period','quadrant','guard_ctrl_by_type','cctv',
    'resolution','delivery','by_area_city','by_region_pc','sites','repeat_sites','calendar',
    'hour_bands','hour_dow','dow','quality','filing_lag_hist','evidence_by_site',
    'by_sa','calibration','by_resolver','effort','data_quality'];
$e1$;
  c_keys_anchor constant text := $a1$  v_known constant text[] := array[
    'meta','kpis','guard_days','headlines','stage_split','series_stage','series_risk',
    'series_type','series_type_all','series_area','series_client','type_totals','crit_hist',
    'agency_hist','guard_hist','crit_by_period','quadrant','guard_ctrl_by_type','cctv',
    'resolution','delivery','by_area_city','by_region_pc','sites','repeat_sites','calendar',
    'hour_bands','hour_dow','dow','holidays','quality','filing_lag_hist','evidence_by_site',
    'by_sa','calibration','by_resolver','effort','data_quality','markers'];
$a1$;

  -- Edit 2: the hol CTE, removed whole.
  c_hol_anchor constant text := $a2$  hol as (
    select h.date, h.name from public.holidays h
    where h.date between v_from_d and v_to_d and (h.client_id is null or h.client_id = v_client)
  ),
$a2$;

  -- Edit 3: the 'holidays' output, removed whole.
  c_out_anchor constant text := $a3$    'holidays', case when v_keys is null or 'holidays' = any(v_keys) then (select jsonb_build_object(
        -- count(DISTINCT date), not count(*). public.holidays is UNIQUE (date, type,
        -- client_id) and its own migration says "same date can exist as a regular holiday
        -- AND a per-client override", so one calendar day legitimately yields two rows.
        -- Counting rows halved the per-holiday rate whenever a client had its own override
        -- on a national holiday, while the numerator's IN-predicate counted the date once.
        -- The hol CTE keeps its name column: markers.holidays wants both names for a date.
        'holiday_n', (select count(*) from inc_w where incident_day in (select date from hol)),
        'holiday_days', (select count(distinct date) from hol),
        'other_n', (select count(*) from inc_w where incident_day not in (select date from hol)),
        'other_days', greatest(0, (v_to_d - v_from_d + 1) - (select count(distinct date) from hol)))) end,
$a3$;

  -- Edit 4: the 'markers' output — the last argument, so the one before loses its comma.
  c_mk_anchor constant text := $a4$    ) end,
    'markers', case when v_keys is null or 'markers' = any(v_keys) then jsonb_build_object(
      'holidays', (select coalesce(jsonb_agg(jsonb_build_object('date', date, 'name', name) order by date), '[]'::jsonb) from hol)) end
$a4$;
  c_mk_edit constant text := $e4$    ) end
$e4$;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'ci_stats' and p.pronargs = 1;
  if v_src is null then
    raise exception 'ci_stats does not exist — this migration edits it, it does not create it';
  end if;

  anchors := array[c_keys_anchor, c_hol_anchor, c_out_anchor, c_mk_anchor];
  edits   := array[c_keys_edit,   '',           '',           c_mk_edit];

  for i in 1 .. array_length(anchors, 1) loop
    if position(anchors[i] in v_src) > 0 then
      v_src := replace(v_src, anchors[i], edits[i]);
      v_changed := true;
    elsif v_src ~* 'holiday' then
      problems := problems || format('ci_stats: edit %s anchor is not in the live body — regenerate the edit rather than forcing it', i);
    end if;
  end loop;

  if array_length(problems, 1) > 0 then
    raise exception E'ci_stats rebuild refused (% problem(s)):\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;

  if v_src ~* 'holiday' then
    raise exception 'ci_stats: the body still mentions holidays after the rebuild';
  end if;
  if v_src ~ '\mhol\M' or position($g$'markers'$g$ in v_src) > 0 then
    raise exception 'ci_stats: a reference to the removed hol CTE / markers key survived';
  end if;

  if not v_changed then
    raise notice 'ci_stats: already fully applied, nothing rewritten';
  else
    execute $head$create or replace function public.ci_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'$head$ || ' as ' || quote_literal(v_src);
  end if;
end;
$rebuild$;

revoke execute on function public.ci_stats(jsonb) from public, anon;
grant execute on function public.ci_stats(jsonb) to authenticated, service_role;
