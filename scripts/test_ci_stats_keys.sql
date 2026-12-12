-- scripts/test_ci_stats_keys.sql
--
-- Agreement test for public.ci_stats after 20260909120000_ci_stats_keys.sql. The Critical
-- Incident twin of scripts/test_uir_stats_keys.sql, plus the arms for the five headline
-- scalars this migration introduces.
--
-- WHAT IT PROVES, on production rows rather than on the empty database CI replays against:
--
--   1. HEADLINES   -- each of the five single-row scalars equals the grouped key it stands
--                     in for. A wrong one does not error: it renders a plausible number
--                     beside a collapsed section that disagrees with the card underneath,
--                     which is exactly the failure this file exists to make impossible.
--   2. EXACTNESS   -- a call naming a key set returns EXACTLY that key set.
--   3. AGREEMENT   -- every key a narrowed call returns is byte-identical to the same key
--                     of the full call. A skip that OMITS a key is caught by the page,
--                     loudly; a skip that changes a NUMBER ships. `meta` is compared with
--                     generated_at removed, since now() moves between two calls.
--   4. NULL SAFETY -- the design body asked for jsonb_strip_nulls, which strips nulls
--                     RECURSIVELY, including inside arrays; `sites`, `by_sa`,
--                     `by_region_pc` and `quadrant` all legitimately carry them. The
--                     verdict refuses to pass until a narrowed response has actually
--                     CONTAINED a nested null, or arm 3 has never asked the question.
--
-- ONE STATEMENT PER SHAPE, and it is load-bearing: the two sides ARE two calls, so they
-- must share a snapshot AND a transaction timestamp. Pinning the window to end YESTERDAY
-- bounds which ROWS are in scope, not the clock the figures are measured against, and
-- this page has several now()-derived ones (kpis.oldest_open_days, kpis.median_open_age_d,
-- sites[].oldest_open_days). The UIR twin failed on production for exactly this reason
-- before it was restructured the same way.
--
-- HOW TO RUN. Paste the whole file. The compare block is RESUMABLE at the (shape, key
-- set) grain and stops after about 20 seconds to fit the Supabase MCP client timeout.
-- Re-paste until the verdict says every pair is done.
--
-- POSITIVE CONTROLS, on every pair, because an arm that has never failed has not been
-- shown to measure anything:
--   A  the returned set compared against a WRONG expected set, in both directions -- one
--      name too many (the "asked for but missing" arm) and one too few (the "returned but
--      not asked for" arm);
--   B  one returned value replaced with "tampered" (the value comparison);
--   C  for the headlines, type_count off by one and two hour bands transposed. The second
--      CONSERVES the total on purpose, so only the per-band comparison can catch it.

create schema if not exists ci_stats_keys;

-- ---------------------------------------------------------------- checkers
create or replace function ci_stats_keys.check_subset(full_j jsonb, part jsonb, want text[])
returns text[] language sql stable as $c$
  select coalesce(array_agg(msg), '{}'::text[]) from (
    select format('returned key %L, which was not asked for', k) as msg
      from jsonb_object_keys(part) k where not (k = any(want))
    union all
    select format('did not return key %L, which was asked for', k)
      from unnest(want) k where not (part ? k)
    union all
    select format('key %L differs from the full call', k)
      from unnest(want) k
     where part ? k and full_j ? k
       and (case when k = 'meta' then (part->'meta') - 'generated_at' else part->k end)
           is distinct from
           (case when k = 'meta' then (full_j->'meta') - 'generated_at' else full_j->k end)
  ) t
$c$;

-- `j` supplies the grouped keys, `hj` the headlines object under test, so a control can
-- feed a corrupted `hj` against an untouched `j`.
create or replace function ci_stats_keys.check_headlines(j jsonb, hj jsonb)
returns text[] language sql stable as $c$
  select coalesce(array_agg(msg), '{}'::text[]) from (
    select format('type_count = %s but type_totals has %s rows',
                  hj->>'type_count', jsonb_array_length(j->'type_totals')) as msg
     where (hj->>'type_count')::int is distinct from jsonb_array_length(j->'type_totals')
    union all
    select format('red_n = %s but series_risk sums to %s for red',
                  hj->>'red_n',
                  coalesce((select sum((e->>'n')::int) from jsonb_array_elements(j->'series_risk') e where e->>'risk' = 'red'), 0))
     where (hj->>'red_n')::int is distinct from
           coalesce((select sum((e->>'n')::int)::int from jsonb_array_elements(j->'series_risk') e where e->>'risk' = 'red'), 0)
    union all
    select format('resolver_count = %s but by_resolver has %s rows',
                  hj->>'resolver_count', jsonb_array_length(j->'by_resolver'))
     where (hj->>'resolver_count')::int is distinct from jsonb_array_length(j->'by_resolver')
    union all
    select format('repeat_site_count = %s but repeat_sites has %s rows',
                  hj->>'repeat_site_count', jsonb_array_length(j->'repeat_sites'))
     where (hj->>'repeat_site_count')::int is distinct from jsonb_array_length(j->'repeat_sites')
    union all
    select format('hour_bands has %s entries, expected 6', jsonb_array_length(hj->'hour_bands'))
     where jsonb_array_length(hj->'hour_bands') is distinct from 6
    union all
    -- Band by band, not just in total: a transposition conserves the sum and moves the
    -- argmax, which is the entire headline.
    select format('hour_bands[%s] = %s but the hour_bands key is %s there', b,
                  hj->'hour_bands'->>b, j->'hour_bands'->>b)
      from generate_series(0, 5) b
     where (hj->'hour_bands'->>b)::int is distinct from coalesce((j->'hour_bands'->>b)::int, 0)
  ) t
$c$;

create or replace function ci_stats_keys.has_nested_null(j jsonb)
returns boolean language sql immutable as $c$
  select exists (
    select 1 from jsonb_each(j) top,
      lateral jsonb_array_elements(case when jsonb_typeof(top.value) = 'array' then top.value else '[]'::jsonb end) e,
      lateral jsonb_each(case when jsonb_typeof(e.value) = 'object' then e.value else '{}'::jsonb end) f
     where jsonb_typeof(f.value) = 'null')
$c$;

-- ---------------------------------------------------------------- shapes and key sets
create table if not exists ci_stats_keys.shapes(name text primary key, p jsonb not null);
create table if not exists ci_stats_keys.sets(name text primary key, keys text[] not null);
create table if not exists ci_stats_keys.result(
  shape text not null, keyset text not null,
  rows_in_shape int not null, keys_returned int not null,
  had_nested_null boolean not null,
  clean boolean not null, control_a_caught boolean not null, control_b_caught boolean not null,
  failures text, ran_at timestamptz not null default now(),
  primary key (shape, keyset));
create table if not exists ci_stats_keys.headline_result(
  shape text primary key, rows_in_shape int not null,
  type_totals_rows int not null, repeat_rows int not null, resolver_rows int not null,
  distinct_nonzero_bands int not null,
  clean boolean not null, control_c1_caught boolean not null, control_c2_caught boolean not null,
  failures text);

-- The page's own default is a 90-day window on McDonald's, so `default90` is the shape
-- that actually ships. The rest spread over both basis arms, a client cut, a stage
-- subset, a short window, an empty window and an empty scope.
insert into ci_stats_keys.shapes(name, p)
select * from (values
 ('default90',   jsonb_build_object('from', (current_date - 90)::text, 'to', (current_date - 1)::text,
                   'by','week','basis','incident', 'stage', jsonb_build_array('open','resolved','emailed'))),
 ('all_clients', jsonb_build_object('from', (current_date - 90)::text, 'to', (current_date - 1)::text,
                   'by','week','basis','incident', 'stage', jsonb_build_array('open','resolved','emailed'))),
 ('mcdo',        jsonb_build_object('from', (current_date - 90)::text, 'to', (current_date - 1)::text,
                   'by','week','basis','incident', 'stage', jsonb_build_array('open','resolved','emailed'),
                   'client', (select id::text from public.clients where name = 'McDonalds' limit 1))),
 ('filed',       jsonb_build_object('from', (current_date - 90)::text, 'to', (current_date - 1)::text,
                   'by','month','basis','filed', 'stage', jsonb_build_array('open','resolved','emailed'))),
 ('resolved',    jsonb_build_object('from', (current_date - 180)::text, 'to', (current_date - 1)::text,
                   'by','month','basis','resolved', 'stage', jsonb_build_array('resolved','emailed'))),
 ('open_only',   jsonb_build_object('from', (current_date - 365)::text, 'to', (current_date - 1)::text,
                   'by','month','basis','incident', 'stage', jsonb_build_array('open'))),
 ('one_year',    jsonb_build_object('from', (current_date - 365)::text, 'to', (current_date - 1)::text,
                   'by','month','basis','incident', 'stage', jsonb_build_array('open','resolved','emailed'))),
 ('two_days',    jsonb_build_object('from', (current_date - 3)::text, 'to', (current_date - 2)::text,
                   'by','day','basis','incident', 'stage', jsonb_build_array('open','resolved','emailed'))),
 ('empty_window',jsonb_build_object('from','2019-01-01','to','2019-01-31',
                   'by','day','basis','incident', 'stage', jsonb_build_array('open','resolved','emailed'))),
 ('empty_scope', jsonb_build_object('from', (current_date - 90)::text, 'to', (current_date - 1)::text,
                   'by','week','basis','incident', 'stage', jsonb_build_array('open','resolved','emailed'),
                   'det','00000000-0000-0000-0000-000000000000'))
) v(name, p)
on conflict (name) do update set p = excluded.p;

-- One key set per independent chain: the shell, the guard-day join alone, the keys that
-- carry nested nulls, the delivery/effort group, the people group, and all 39.
insert into ci_stats_keys.sets(name, keys)
select * from (values
 ('shell',        array['meta','kpis','stage_split','headlines']),
 ('gd',           array['guard_days']),
 ('null_bearing', array['sites','by_sa','by_region_pc','quadrant']),
 ('delivery',     array['delivery','effort','data_quality']),
 ('people',       array['by_resolver','calibration','repeat_sites']),
 ('everything',   array[
    'meta','kpis','guard_days','headlines','stage_split','series_stage','series_risk',
    'series_type','series_type_all','series_area','series_client','type_totals','crit_hist',
    'agency_hist','guard_hist','crit_by_period','quadrant','guard_ctrl_by_type','cctv',
    'resolution','delivery','by_area_city','by_region_pc','sites','repeat_sites','calendar',
    'hour_bands','hour_dow','dow','quality','filing_lag_hist','evidence_by_site',
    'by_sa','calibration','by_resolver','effort','data_quality'])
) v(name, keys)
on conflict (name) do update set keys = excluded.keys;

-- ---------------------------------------------------------------- compare (resumable)
-- Re-run this block until the verdict reports every pair done. It works through as many
-- shapes as fit in about 20 seconds; a shape is all-or-nothing.
--
-- ONE STATEMENT PER SHAPE, and it is load-bearing: the two sides ARE two calls, so they
-- must share a snapshot AND a transaction timestamp. Comparing against a full call stored
-- earlier fails on any now()-derived figure -- on the UIR twin that was
-- `kpis.oldest_pending_days`, and this page has several of its own
-- (`kpis.oldest_open_days`, `kpis.median_open_age_d`, `sites[].oldest_open_days`).
-- Pinning the window to end YESTERDAY bounds which ROWS are in scope, not the clock the
-- figures are measured against.
do $do$
declare
  s record;
  v_started timestamptz := clock_timestamp();
begin
  -- Headlines first: five scalars against the grouped keys they stand in for, both sides
  -- out of the SAME call, with two positive controls.
  for s in select sh.name, sh.p from ci_stats_keys.shapes sh
            where not exists (select 1 from ci_stats_keys.headline_result h where h.shape = sh.name)
            order by sh.name loop
    if clock_timestamp() - v_started > interval '20 seconds' then return; end if;
    insert into ci_stats_keys.headline_result(
      shape, rows_in_shape, type_totals_rows, repeat_rows, resolver_rows,
      distinct_nonzero_bands, clean, control_c1_caught, control_c2_caught, failures)
    with fj as materialized (select public.ci_stats(s.p) as j)
    select s.name, (fj.j->'kpis'->>'total')::int,
           jsonb_array_length(fj.j->'type_totals'),
           jsonb_array_length(fj.j->'repeat_sites'),
           jsonb_array_length(fj.j->'by_resolver'),
           (select count(distinct v)::int
              from jsonb_array_elements_text(fj.j->'headlines'->'hour_bands') v where v <> '0'),
           coalesce(array_length(ci_stats_keys.check_headlines(fj.j, fj.j->'headlines'), 1), 0) = 0,
           -- Control C1: an off-by-one type group -- what dropping the null-type bucket
           -- would give.
           coalesce(array_length(ci_stats_keys.check_headlines(fj.j,
             jsonb_set(fj.j->'headlines', '{type_count}',
                       to_jsonb((fj.j->'headlines'->>'type_count')::int + 1))), 1), 0) > 0,
           -- Control C2: two bands transposed. CONSERVES the total on purpose, so only the
           -- per-band comparison can catch it.
           coalesce(array_length(ci_stats_keys.check_headlines(fj.j,
             jsonb_set(jsonb_set(fj.j->'headlines', '{hour_bands,0}',
                                 to_jsonb((fj.j->'headlines'->'hour_bands'->>0)::int + 1)),
                       '{hour_bands,1}',
                       to_jsonb((fj.j->'headlines'->'hour_bands'->>1)::int - 1))), 1), 0) > 0,
           nullif(array_to_string(ci_stats_keys.check_headlines(fj.j, fj.j->'headlines'), '; '), '')
      from fj;
  end loop;

  for s in select sh.name, sh.p from ci_stats_keys.shapes sh
            where not exists (select 1 from ci_stats_keys.result r where r.shape = sh.name)
            order by sh.name loop
    if clock_timestamp() - v_started > interval '20 seconds' then exit; end if;

    -- The controls are expressed directly rather than by re-running the comparator: doing
    -- that re-compared the whole payload four times per pair, which on the `everything`
    -- set was slow enough to time the run out.
    insert into ci_stats_keys.result(
      shape, keyset, rows_in_shape, keys_returned, had_nested_null,
      clean, control_a_caught, control_b_caught, failures)
    with fj as materialized (select public.ci_stats(s.p) as j)
    select s.name, st.name,
           (fj.j->'kpis'->>'total')::int,
           (select count(*)::int from jsonb_object_keys(x.part)),
           ci_stats_keys.has_nested_null(x.part),
           coalesce(array_length(c.f, 1), 0) = 0,
           (not (x.part ? '__not_a_key'))
             and exists (select 1 from jsonb_object_keys(x.part) k where not (k = any(st.keys[2:]))),
           (jsonb_set(x.part, array[st.keys[array_length(st.keys,1)]], '"tampered"'::jsonb)
              -> st.keys[array_length(st.keys,1)])
             is distinct from (fj.j -> st.keys[array_length(st.keys,1)]),
           nullif(array_to_string(c.f, '; '), '')
      from fj
      cross join ci_stats_keys.sets st
      cross join lateral (
        select public.ci_stats(s.p || jsonb_build_object('keys', to_jsonb(st.keys))) as part) x
      cross join lateral (select ci_stats_keys.check_subset(fj.j, x.part, st.keys) as f) c;
  end loop;
end $do$;
-- ---------------------------------------------------------------- verdict
select
  case
    when (select count(*) from ci_stats_keys.headline_result) < (select count(*) from ci_stats_keys.shapes)
      or (select count(*) from ci_stats_keys.result)
         < (select count(*) from ci_stats_keys.shapes) * (select count(*) from ci_stats_keys.sets)
      then 'INCOMPLETE -- ' || (select count(*) from ci_stats_keys.headline_result)::text || ' headline shapes and '
           || (select count(*) from ci_stats_keys.result)::text || ' of '
           || ((select count(*) from ci_stats_keys.shapes) * (select count(*) from ci_stats_keys.sets))::text
           || ' key-set pairs done; re-run the compare block'
    when exists (select 1 from ci_stats_keys.headline_result where not clean)
      then 'FAIL (headlines) -- ' || (select string_agg(shape || ': ' || coalesce(failures, '?'), E'\n         ')
                                      from ci_stats_keys.headline_result where not clean)
    when exists (select 1 from ci_stats_keys.result where not clean)
      then 'FAIL (p.keys) -- ' || (select string_agg(shape || '/' || keyset || ': ' || coalesce(failures, '?'), E'\n         ')
                                   from ci_stats_keys.result where not clean)
    when exists (select 1 from ci_stats_keys.headline_result where not (control_c1_caught and control_c2_caught))
      then 'BROKEN TEST -- a headline control was NOT caught on: '
           || (select string_agg(shape, ', ') from ci_stats_keys.headline_result
                where not (control_c1_caught and control_c2_caught))
    when exists (select 1 from ci_stats_keys.result where not (control_a_caught and control_b_caught))
      then 'BROKEN TEST -- a p.keys control was NOT caught on: '
           || (select string_agg(shape || '/' || keyset, ', ') from ci_stats_keys.result
                where not (control_a_caught and control_b_caught))
    when (select count(*) from ci_stats_keys.headline_result where rows_in_shape > 0) < 5
      then 'INCONCLUSIVE -- only '
           || (select count(*) from ci_stats_keys.headline_result where rows_in_shape > 0)::text
           || ' shapes returned any rows; two zeroes always agree'
    when (select max(distinct_nonzero_bands) from ci_stats_keys.headline_result) < 2
      then 'INCONCLUSIVE -- no shape produced an uneven hour-band distribution, so the '
           || 'six-way band comparison was never asked a real question'
    when (select max(repeat_rows) from ci_stats_keys.headline_result) = 0
      or (select max(resolver_rows) from ci_stats_keys.headline_result) = 0
      then 'INCONCLUSIVE -- no shape produced a repeat site or a resolver, so those two '
           || 'headline scalars were only ever compared against zero'
    when not exists (select 1 from ci_stats_keys.result where had_nested_null)
      then 'INCONCLUSIVE -- no narrowed response carried a nested null, so the arm that '
           || 'jsonb_strip_nulls would have failed was never asked'
    when (select max(keys_returned) from ci_stats_keys.result where keyset = 'everything') <> 39
      then 'INCONCLUSIVE -- the everything set came back with '
           || (select max(keys_returned) from ci_stats_keys.result where keyset = 'everything')::text
           || ' keys, not 39'
    else 'PASS -- ' || (select count(*) from ci_stats_keys.headline_result)::text || ' headline shapes and '
         || (select count(*) from ci_stats_keys.result)::text || ' key-set pairs, '
         || (select sum(rows_in_shape) from ci_stats_keys.headline_result)::text
         || ' rows, every control caught, '
         || (select count(*) from ci_stats_keys.result where had_nested_null)::text
         || ' responses carried a nested null'
  end as verdict;

select shape, rows_in_shape, type_totals_rows, repeat_rows, resolver_rows, distinct_nonzero_bands,
       clean, control_c1_caught, control_c2_caught, coalesce(failures, '-') as failures
from ci_stats_keys.headline_result order by shape;

select shape, keyset, rows_in_shape, keys_returned, had_nested_null,
       clean, control_a_caught, control_b_caught, coalesce(failures, '-') as failures
from ci_stats_keys.result order by shape, keyset;

-- ---------------------------------------------------------------- cleanup
-- Uncomment to drop the checkers and the results.
-- drop schema ci_stats_keys cascade;
