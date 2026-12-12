-- uir_stats: make agg_inc's comment true, and drop the counter it was written for.
--
-- The agg_inc comment said the 24 hourly counters (h00..h23) sum to agg_inc.total
-- "asserted below, so a future nullable incident_date raises here". Nothing asserted it:
-- the function's only RAISEs validate p.from / p.to / p.keys, and agg_inc.total was never
-- read anywhere (the one reader, the `headlines` key, takes w.h00..w.h23 only).
--
-- Owner decision 2026-09-30: fix the comment, do NOT add a check. A RAISE inside this
-- stable read RPC would take the whole UIR stats page down on bad data rather than let
-- one headline drift. And a data_quality counter would always read 0 while
-- guard_uirs.incident_date is NOT NULL, which is the real guarantee.
-- scripts/test_uir_stats_headline_scalars.sql pins that column and checks
-- hour_counts against the dow partition of the same rows.
--
-- One anchored in-place edit (the pattern of 20260928130000 — the body is ~900 lines
-- and is never restated): agg_inc's two comment paragraphs plus its unused `total`
-- column. Output is byte-identical (proved on prod by a rolled-back dry run before
-- this was applied), so no stats key changes and lint:stats-keys is untouched.
--
-- Replays from zero cleanly: function body only, no rows touched. Every SET is restated
-- because CREATE OR REPLACE ... SET replaces the whole proconfig array.

do $rebuild$
declare
  v_src text;

  c_anchor constant text := $a1$  -- The incident-pinned twin of `agg`: ONE materialised pass over `inc_w` carrying
  -- all 24 hourly counters AND the total they must sum to. `total` is here
  -- rather than read off `kpis` precisely because kpis is the COHORT total -- on a
  -- non-incident basis the two legitimately differ, and the assertion has to be against
  -- the population the counters were actually drawn from, off the same pass.
  --
  -- hour_counts (h00..h23) == heatmapGrid(hour_dow).hourTotals. The `when` headline is
  -- peakWindow(hour_dow, 4), a 4-hour window slid over 24 CIRCULAR start positions
  -- (lib/uir-stats/where-when.ts) -- NOT a fixed set of bands, so it does not reduce to a
  -- handful of filtered counts the way CI's hour_bands does. All 24 hourly totals are
  -- needed; the argmax and the share stay client-side, computed from this array alone
  -- (share = best / sum(hour_counts)).
  -- incident_date is NOT NULL on guard_uirs, so every row falls in exactly one of these
  -- filters and the 24 sum to agg_inc.total -- asserted below, so a future nullable
  -- incident_date raises here instead of silently moving the headline.
  agg_inc as materialized (
    select
      count(*)::int as total,
$a1$;
  c_edit constant text := $e1$  -- The incident-pinned twin of `agg`: ONE materialised pass over `inc_w` carrying
  -- all 24 hourly counters. Off `inc_w`, not the cohort, because the hour grid they
  -- total is incident-pinned -- on a non-incident basis kpis.total legitimately
  -- differs from sum(hour_counts).
  --
  -- hour_counts (h00..h23) == heatmapGrid(hour_dow).hourTotals. The `when` headline is
  -- peakWindow(hour_dow, 4), a 4-hour window slid over 24 CIRCULAR start positions
  -- (lib/uir-stats/where-when.ts) -- NOT a fixed set of bands, so it does not reduce to a
  -- handful of filtered counts the way CI's hour_bands does. All 24 hourly totals are
  -- needed; the argmax and the share stay client-side, computed from this array alone
  -- (share = best / sum(hour_counts)).
  -- incident_date is NOT NULL on guard_uirs, so every row falls in exactly one of these
  -- filters and the 24 sum to the rows of inc_w. NOTHING HERE CHECKS THAT, on purpose:
  -- a RAISE in this read RPC would take the stats page down on bad data. The column
  -- constraint is the guarantee; scripts/test_uir_stats_headline_scalars.sql pins it
  -- and checks hour_counts against the dow partition of the same rows.
  agg_inc as materialized (
    select
$e1$;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'uir_stats' and p.pronargs = 1;
  if v_src is null then
    raise exception 'uir_stats does not exist — this migration edits it, it does not create it';
  end if;

  if position(c_anchor in v_src) > 0 then
    v_src := replace(v_src, c_anchor, c_edit);
  elsif position('asserted below' in v_src) > 0 then
    -- The false comment is still there but not in the shape this edit expects: the body
    -- was edited since this migration was written. Refuse rather than half-apply.
    raise exception 'uir_stats: agg_inc anchor is not in the live body — regenerate the edit rather than forcing it';
  else
    raise notice 'uir_stats: agg_inc comment already fixed, nothing rewritten';
    return;
  end if;

  -- Postconditions on the text about to be installed.
  if position('asserted below' in v_src) > 0 then
    raise exception 'uir_stats: the "asserted below" claim survived the rebuild';
  end if;
  if position('count(*)::int as total,' in v_src) > 0 then
    raise exception 'uir_stats: agg_inc still declares the unread total column';
  end if;
  if position('agg_inc as materialized' in v_src) = 0 or position('as h23' in v_src) = 0 then
    raise exception 'uir_stats: agg_inc or its hourly counters went missing';
  end if;

  execute $head$create or replace function public.uir_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'$head$ || ' as ' || quote_literal(v_src);
end;
$rebuild$;

-- The live half of the pin (the pattern of 20260907230000). lint:plan-cache reads the
-- EXECUTEd header above from the migration text; this block, run by the from-zero
-- replay and on prod, is what fails if the installed function lost a SET anyway.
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

-- Belt and braces: CREATE OR REPLACE keeps role grants, and functions_born_closed only
-- strips PUBLIC — restate the intended ACL so a replay from any state ends the same.
revoke execute on function public.uir_stats(jsonb) from public, anon;
grant execute on function public.uir_stats(jsonb) to authenticated, service_role;
