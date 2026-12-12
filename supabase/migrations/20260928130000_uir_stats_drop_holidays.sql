-- uir_stats loses the holidays feature (owner decision 2026-09-28: holidays do not
-- matter to the business; the whole feature is removed).
--
-- public.holidays was never filled on prod (0 rows), so every figure this removes was
-- always the empty case: holidays.days = 0, holidays.n = 0, markers.holidays = [].
-- The app stopped reading them in #1224; this migration stops building them so
-- 20260928130200 can drop the table.
--
-- Removed from the live body, by anchored in-place edits (the pattern of
-- 20260918150000 / 20260918190000 — the body is ~900 lines and is never restated):
--   1. 'holidays' from v_known (and so from the result).
--   2. the `hd` CTE (holidays in range).
--   3. hol_n / hol_other_n in agg_inc and its `left join hd`.
--   4. the 'holidays' output (the holiday vs other-day split).
--   5. markers.holidays (markers keeps go_lives — the daily trend still draws them).
--   6. three comments that described the above.
--
-- lint:stats-keys reads the FIRST `v_known` list in the newest migration that defines
-- uir_stats, so the edit constant carrying the NEW list is declared before its anchor.
--
-- Replays from zero cleanly: function body only, no rows touched. CREATE OR REPLACE
-- keeps the existing grants (authenticated, service_role); every SET is restated
-- because CREATE OR REPLACE ... SET replaces the whole proconfig array.

do $rebuild$
declare
  v_src     text;
  v_changed boolean := false;
  -- 🚨 format() on every append: `problems || '<literal>'` resolves to array || array
  -- and dies with `malformed array literal` (see 20260918190000).
  problems  text[] := '{}';
  anchors   text[];
  edits     text[];

  -- Edit 1 (the NEW list first — see header).
  c_keys_edit constant text := $e1$  v_known constant text[] := array[
    'meta','kpis','status_split','headlines','guard_days','series_status','series_risk',
    'series_type','series_area','series_client','type_totals','top_sites','backlog_age',
    'turnaround','daily','pareto','by_area_city','by_region_pc','sites','repeat_issues',
    'controllable_by_type','dow','hour_dow','quality','markers','backlog',
    'rejection_reasons','by_sa','by_reviewer','guards','data_quality','streaks'];
$e1$;
  c_keys_anchor constant text := $a1$  v_known constant text[] := array[
    'meta','kpis','status_split','headlines','guard_days','series_status','series_risk',
    'series_type','series_area','series_client','type_totals','top_sites','backlog_age',
    'turnaround','daily','pareto','by_area_city','by_region_pc','sites','repeat_issues',
    'controllable_by_type','dow','holidays','hour_dow','quality','markers','backlog',
    'rejection_reasons','by_sa','by_reviewer','guards','data_quality','streaks'];
$a1$;

  -- Edit 2: the hd CTE, removed whole.
  c_hd_anchor constant text := $a2$  -- Holidays in range: national (client_id null) plus the selected client's own.
  hd as (
    select distinct h.date as d
    from public.holidays h
    where h.date between v_from_d and v_to_d
      and (h.client_id is null or h.client_id = v_client)
  ),
$a2$;

  -- Edit 3: agg's comment named the split and the hd join it no longer has.
  c_agg_anchor constant text := $a3$  -- backlog_age, meta.row_count, the holiday split and seven of the data_quality
  -- counts were nine separate scalar subqueries, i.e. nine scans of a wide
  -- materialised CTE for figures that all come off the same rows. Same figures.
  -- `hd` is distinct on d, so the left join cannot fan a row out.
$a3$;
  c_agg_edit constant text := $e3$  -- backlog_age, meta.row_count, a since-removed day split and seven of the data_quality
  -- counts were nine separate scalar subqueries, i.e. nine scans of a wide
  -- materialised CTE for figures that all come off the same rows. Same figures.
$e3$;

  -- Edit 4: agg_inc's comment.
  c_inc_doc_anchor constant text := $a4$  -- The incident-pinned twin of `agg`: ONE materialised pass over `inc_w` carrying the
  -- holiday split, all 24 hourly counters AND the total they must sum to. `total` is here
$a4$;
  c_inc_doc_edit constant text := $e4$  -- The incident-pinned twin of `agg`: ONE materialised pass over `inc_w` carrying
  -- all 24 hourly counters AND the total they must sum to. `total` is here
$e4$;

  -- Edit 5: agg_inc's two split counters.
  c_inc_cols_anchor constant text := $a5$      count(*)::int as total,
      count(*) filter (where h.d is not null) as hol_n,
      count(*) filter (where h.d is null) as hol_other_n,
$a5$;
  c_inc_cols_edit constant text := $e5$      count(*)::int as total,
$e5$;

  -- Edit 6: agg_inc's join to hd (distinct on d, so dropping it cannot change a count).
  c_inc_join_anchor constant text := $a6$    from inc_w i
    left join hd h on h.d = i.incident_day
  ),
$a6$;
  c_inc_join_edit constant text := $e6$    from inc_w i
  ),
$e6$;

  -- Edit 7: the 'holidays' output, removed whole.
  c_out_anchor constant text := $a7$    -- Holiday vs non-holiday split, both sides with their guard-days so the client
    -- can compare per guard-day. top_types = what gets filed on holidays.
    'holidays', case when v_keys is null or 'holidays' = any(v_keys) then (
      select jsonb_build_object(
        'days',       (select count(*) from hd),
        'n',          (select hol_n from agg_inc),
        'guard_days', (select count(*) from gd g where exists (select 1 from hd where hd.d = g.d)),
        'other_days', (select count(*) from days) - (select count(*) from hd),
        'other_n',    (select hol_other_n from agg_inc),
        'other_guard_days', (select count(*) from gd g where not exists (select 1 from hd where hd.d = g.d)),
        'top_types',  (select coalesce(jsonb_agg(jsonb_build_object('type', type, 'n', n) order by n desc), '[]'::jsonb)
                       from (select incident_type type, count(*) n from inc_w i
                             where exists (select 1 from hd where hd.d = i.incident_day)
                             group by 1 order by n desc limit 3) t))) end,
$a7$;

  -- Edit 8: markers' comment.
  c_mk_doc_anchor constant text := $a8$    -- same place filters) and holidays in range.
$a8$;
  c_mk_doc_edit constant text := $e8$    -- same place filters).
$e8$;

  -- Edit 9: markers.holidays. go_lives absorbs the paren that closed jsonb_build_object.
  c_mk_anchor constant text := $a9$          and (v_det    is null or d.id = v_det)),
      'holidays', (
        select coalesce(jsonb_agg(jsonb_build_object('day', h.date, 'name', h.name) order by h.date, h.name), '[]'::jsonb)
        from public.holidays h
        where h.date between v_from_d and v_to_d
          and (h.client_id is null or h.client_id = v_client)))
$a9$;
  c_mk_edit constant text := $e9$          and (v_det    is null or d.id = v_det)))
$e9$;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'uir_stats' and p.pronargs = 1;
  if v_src is null then
    raise exception 'uir_stats does not exist — this migration edits it, it does not create it';
  end if;

  anchors := array[c_keys_anchor, c_hd_anchor, c_agg_anchor, c_inc_doc_anchor, c_inc_cols_anchor,
                   c_inc_join_anchor, c_out_anchor, c_mk_doc_anchor, c_mk_anchor];
  edits   := array[c_keys_edit,   '',          c_agg_edit,   c_inc_doc_edit,   c_inc_cols_edit,
                   c_inc_join_edit,   '',           c_mk_doc_edit,   c_mk_edit];

  for i in 1 .. array_length(anchors, 1) loop
    if position(anchors[i] in v_src) > 0 then
      v_src := replace(v_src, anchors[i], edits[i]);
      v_changed := true;
    elsif v_src ~* 'holiday' then
      -- The anchor is gone but holiday code is still there: the body was edited since
      -- this migration was written. Refuse rather than install a half-edited function.
      problems := problems || format('uir_stats: edit %s anchor is not in the live body — regenerate the edit rather than forcing it', i);
    end if;
  end loop;

  if array_length(problems, 1) > 0 then
    raise exception E'uir_stats rebuild refused (% problem(s)):\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;

  -- Postconditions on the text about to be installed, whichever run made the edits.
  if v_src ~* 'holiday' then
    raise exception 'uir_stats: the body still mentions holidays after the rebuild';
  end if;
  if v_src ~ '\mhd\M' or position('hol_n' in v_src) > 0 then
    raise exception 'uir_stats: a reference to the removed hd CTE / hol_n counters survived';
  end if;
  if position($g$'go_lives'$g$ in v_src) = 0 then
    raise exception 'uir_stats: markers.go_lives went missing — only markers.holidays was to go';
  end if;

  if not v_changed then
    raise notice 'uir_stats: already fully applied, nothing rewritten';
  else
    execute $head$create or replace function public.uir_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'$head$ || ' as ' || quote_literal(v_src);
  end if;
end;
$rebuild$;

-- Belt and braces: CREATE OR REPLACE keeps role grants, and functions_born_closed only
-- strips PUBLIC — restate the intended ACL so a replay from any state ends the same.
revoke execute on function public.uir_stats(jsonb) from public, anon;
grant execute on function public.uir_stats(jsonb) to authenticated, service_role;
