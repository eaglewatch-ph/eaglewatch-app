-- 20260916110000_uir_stats_series_client_id.sql
--
-- `uir_stats.series_client` carries the CLIENT'S ID alongside its name.
--
-- THE GAP. The UIR period card's stack can be split five ways, and four of the five
-- splits have segments that are controls: clicking one opens the reports behind it.
-- `client` was the exception, and not by oversight — `series_client` grouped by
-- `coalesce(client_name, 'Unknown')`, a NAME, while the `client` filter param is a client
-- UUID (lib/uir-stats/params.ts; the drawer's breadcrumb resolves it through
-- `options.clients`, which is `select id, name from clients`). There was no value on the
-- row the filter could take, so one stack out of five stayed a picture while its four
-- siblings were routes into the data.
--
-- The twin of 20260915160000, which did the same for `ci_stats` (#1148). Same shape, same
-- reasoning, same byte delta — the two RPCs build this block letter for letter.
--
-- WHAT CHANGES. One key, additively: each row gains `client_id`, null for a report with no
-- site — which is exactly what `coalesce(..., 'Unknown')` was already labelling. The
-- grouping gains `client_id` alongside the name, so two client rows sharing a name no
-- longer merge two cohorts into one bar: they split, and lib/uir-stats/period-bars.ts
-- withdraws the drill for any name that does not resolve to exactly ONE id rather than
-- guessing which client was meant. `client_id` is already selected onto `inp`
-- (`b.client_id`, 20260914110000 l.174); nothing new is read and no scan changes.
--
-- WHY A REBUILD AND NOT A RESTATEMENT. `uir_stats` is a 56 KB body that several branches
-- have edited in the last fortnight, and a migration that restates it in full installs ITS
-- OWN pre-image — so a full restatement generated today silently reverts whatever landed
-- between generating it and merging it. This edits the live body in place instead,
-- anchored on the two lines it changes, and refuses to install if the anchor is not found.
-- Deliberately NO whole-body md5 pin: that would couple this file to one exact upstream
-- body and make it fail against any other, which is the same coupling in a different
-- place — and, worse, a from-zero-replay bomb the moment a sibling migration lands with a
-- filename that sorts before this one. The anchor plus the postcondition below asserts
-- what this migration is FOR, not which week it was written in.
--
-- Both proconfig pins are restated because CREATE OR REPLACE ... SET REPLACES the whole
-- proconfig array rather than merging into it; dropping `plan_cache_mode =
-- 'force_custom_plan'` costs a 10-50x regression from the sixth call on a pooled
-- connection, with no error at all (npm run lint:plan-cache).

do $rebuild$
declare
  v_src text;
  v_out text;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'uir_stats' and p.pronargs = 1;
  if v_src is null then
    raise exception 'uir_stats does not exist — this migration edits it, it does not create it';
  end if;

  -- Already carrying the id (a re-run): nothing to do, and saying so beats a failed anchor
  -- check that looks like drift.
  if position($probe$'client_id', client_id$probe$ in v_src) > 0 then
    raise notice 'uir_stats already emits series_client.client_id — skipping';
    return;
  end if;

  if position($anchor$'series_client', case when v_keys is null or 'series_client' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'client', client, 'n', n) order by bucket, client), '[]'::jsonb)
      from (select bucket, coalesce(client_name, 'Unknown') client, count(*) n from inp group by 1, 2) t) end,$anchor$ in v_src) = 0 then
    raise exception 'uir_stats: the series_client anchor is not in the live body — it has been edited since this migration was written; regenerate the edit rather than forcing it';
  end if;

  v_out := replace(v_src,
    $anchor$'series_client', case when v_keys is null or 'series_client' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'client', client, 'n', n) order by bucket, client), '[]'::jsonb)
      from (select bucket, coalesce(client_name, 'Unknown') client, count(*) n from inp group by 1, 2) t) end,$anchor$,
    $edit$'series_client', case when v_keys is null or 'series_client' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'client', client, 'client_id', client_id, 'n', n) order by bucket, client), '[]'::jsonb)
      from (select bucket, client_id, coalesce(client_name, 'Unknown') client, count(*) n from inp group by 1, 2, 3) t) end,$edit$);

  -- The edit changed exactly one region and changed it in the direction intended. A
  -- `replace()` that matched nothing returns its input unchanged and installs happily.
  if v_out = v_src then
    raise exception 'uir_stats: the series_client replacement was a no-op';
  end if;
  if length(v_out) - length(v_src) <> 38 then
    raise exception 'uir_stats: the series_client edit changed % bytes, expected 38', length(v_out) - length(v_src);
  end if;

  execute $head$create or replace function public.uir_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'$head$ || ' as ' || quote_literal(v_out);
end;
$rebuild$;

-- The default ACL no longer grants EXECUTE to PUBLIC on a new function, but CREATE OR
-- REPLACE of an EXISTING one keeps its ACL — restated so a from-zero replay lands where
-- production is.
revoke execute on function public.uir_stats(jsonb) from public, anon;
grant execute on function public.uir_stats(jsonb) to authenticated, service_role;

-- =============================================================================
-- Postconditions. Shape only: every arm reads the function this block just wrote, so an
-- empty database satisfies all of them and a from-zero replay asserts exactly what
-- production does. Nothing prod-keyed, no row counts.
--
-- replay-ok: shape assertions over a self-made call — no target rows
-- =============================================================================
do $verify$
declare
  problems text[] := '{}';
  v_row    jsonb;
  v_src    text;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'uir_stats' and p.pronargs = 1;
  if position($probe$'client_id', client_id$probe$ in v_src) = 0 then
    problems := problems || format('uir_stats does not emit series_client.client_id');
  end if;

  -- An empty window returns `[]`, which proves the key is BUILT and the SQL parses — the
  -- failure a bad edit actually produces (a syntax error raises on the call, not on the
  -- install, because plpgsql only plans a statement when it runs it).
  v_row := public.uir_stats(jsonb_build_object(
    'from', '1900-01-01', 'to', '1900-01-02', 'by', 'day', 'basis', 'incident',
    'keys', jsonb_build_array('series_client')));
  if v_row->'series_client' is null then
    problems := problems || format('uir_stats no longer returns series_client when it is asked for');
  end if;
  if jsonb_typeof(v_row->'series_client') <> 'array' then
    problems := problems || format('series_client came back as %s, not an array', jsonb_typeof(v_row->'series_client'));
  end if;

  if array_length(problems, 1) > 0 then
    raise exception E'uir_stats series_client postcondition failed (% problem(s)):\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;
end;
$verify$;
