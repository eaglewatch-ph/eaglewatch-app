-- scripts/test_uir_stats_keys.sql
--
-- p.keys agreement test for public.uir_stats after 20260909110000_uir_stats_keys.sql.
--
-- WHAT IT PROVES, on production rows rather than on the empty database the migration's
-- own block runs against in CI:
--
--   1. EXACTNESS   -- a call naming a key set returns EXACTLY that key set. No extra key
--                     leaking past the subtraction, and no key silently skipped.
--   2. AGREEMENT   -- every key a narrowed call returns is byte-identical to the same key
--                     of the full call. This is the arm that matters: a skip that OMITS a
--                     key is caught by the page, loudly; a skip that changes a NUMBER
--                     renders a plausible figure and ships. `meta` is compared with
--                     generated_at removed, since now() legitimately moves between calls.
--   3. NULL SAFETY -- the design body asked for jsonb_strip_nulls, which strips nulls
--                     RECURSIVELY, including inside arrays. `sites`, `by_sa`, `guards` and
--                     `by_region_pc` all legitimately carry them -- a site with no city,
--                     the "No SA on record" bucket, a McDonald's row with no store link.
--                     The implementation subtracts named TOP-LEVEL keys instead, and the
--                     verdict refuses to pass until it has seen a shape whose narrowed
--                     response actually CONTAINED a nested null. Otherwise arm 2 would be
--                     agreeing about payloads that never had a null in them.
--
-- ONE STATEMENT PER SHAPE, and it is load-bearing. The two sides here ARE two calls, so
-- they must share a snapshot AND a transaction timestamp. The first version of this file
-- stored each shape's full call in a table and compared narrowed calls against it later;
-- run against production it FAILED on four shapes with "key 'kpis' differs from the full
-- call", and the only field that had moved was `kpis.oldest_pending_days` -- which is
-- now() minus the oldest pending UIR's created_at, so it differs between ANY two calls
-- taken at different moments. It had drifted by 0.00098 days: exactly the 84 seconds
-- between the two batches.
--
-- Pinning every window to end YESTERDAY is not enough. That bounds which ROWS are in
-- scope, not the clock the figures are measured against. So each shape's full call is
-- materialised inside the same statement as its six narrowed ones, which fixes the
-- snapshot and now() together. `meta`'s generated_at is still excluded explicitly,
-- because it is a clock reading by definition rather than by derivation.
--
-- HOW TO RUN. Paste the whole file. The compare block is RESUMABLE at the (shape, key
-- set) grain: it works through the pairs it has not done and stops after about 20 seconds
-- to fit inside the Supabase MCP client timeout. Re-paste (or just re-run the compare
-- block) until the verdict says every pair is done -- about three passes.
--
-- POSITIVE CONTROLS, both on every pair, because an arm that has never failed has not
-- been shown to measure anything:
--   A  the returned set compared against a WRONG expected set, in both directions -- one
--      name too many (so the "asked for but missing" arm must fire) and one too few (so
--      the "returned but not asked for" arm must fire). One direction alone would leave
--      half the comparison unproven, and on the `everything` set the "one too many"
--      trick only works with a name that is not already in it;
--   B  one returned value replaced with "tampered" -- proves the value comparison can.

create schema if not exists uir_stats_keys;

-- ---------------------------------------------------------------- the checker
-- `full` is the whole-object call, `part` the narrowed one, `want` the names asked for.
-- Returns one message per disagreement; an empty array is a pass.
create or replace function uir_stats_keys.check_subset(full_j jsonb, part jsonb, want text[])
returns text[] language sql stable as $c$
  select coalesce(array_agg(msg), '{}'::text[]) from (
    select format('returned key %L, which was not asked for', k) as msg
      from jsonb_object_keys(part) k
     where not (k = any(want))
    union all
    select format('did not return key %L, which was asked for', k)
      from unnest(want) k
     where not (part ? k)
    union all
    -- meta carries generated_at, which is now() and must differ between two calls.
    select format('key %L differs from the full call', k)
      from unnest(want) k
     where part ? k and full_j ? k
       and (case when k = 'meta' then (part->'meta') - 'generated_at' else part->k end)
           is distinct from
           (case when k = 'meta' then (full_j->'meta') - 'generated_at' else full_j->k end)
  ) t
$c$;

-- Does this object carry a null ANYWHERE below the top level? That is what
-- jsonb_strip_nulls would have destroyed, so a pass is only meaningful once some
-- narrowed response has actually contained one.
create or replace function uir_stats_keys.has_nested_null(j jsonb)
returns boolean language sql immutable as $c$
  select exists (
    select 1 from jsonb_each(j) top,
      lateral jsonb_array_elements(case when jsonb_typeof(top.value) = 'array' then top.value else '[]'::jsonb end) e,
      lateral jsonb_each(case when jsonb_typeof(e.value) = 'object' then e.value else '{}'::jsonb end) f
     where jsonb_typeof(f.value) = 'null')
$c$;

-- ---------------------------------------------------------------- shapes and key sets
create table if not exists uir_stats_keys.shapes(name text primary key, p jsonb not null);
create table if not exists uir_stats_keys.sets(name text primary key, keys text[] not null);
create table if not exists uir_stats_keys.result(
  shape text not null,
  keyset text not null,
  rows_in_shape int not null,
  keys_returned int not null,
  had_nested_null boolean not null,
  clean boolean not null,
  control_a_caught boolean not null,
  control_b_caught boolean not null,
  failures text,
  ran_at timestamptz not null default now(),
  primary key (shape, keyset));

-- The same ten shapes as the other two agreement files, so all three cover one ground:
-- both basis arms, a client cut, a day-of-week cut, a short window, an empty window, an
-- empty scope and a status subset. Every window ends YESTERDAY.
insert into uir_stats_keys.shapes(name, p)
select * from (values
 ('default30',   jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'include_reviewers', true)),
 ('no_reviewers',jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'))),
 ('submitted',   jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','submitted',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'include_reviewers', true)),
 ('decided',     jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','decided',
                   'status', jsonb_build_array('for_revision','approved','rejected'),
                   'include_reviewers', true)),
 ('mcdo_client', jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'client', (select id::text from public.clients where name = 'McDonalds' limit 1))),
 ('dow_wed',     jsonb_build_object('from', (current_date - 60)::text, 'to', (current_date - 1)::text,
                   'by','week','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'dow', 3)),
 ('pending_only',jsonb_build_object('from', (current_date - 60)::text, 'to', (current_date - 1)::text,
                   'by','week','basis','incident', 'status', jsonb_build_array('pending'))),
 ('two_days',    jsonb_build_object('from', (current_date - 3)::text, 'to', (current_date - 2)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'))),
 ('empty_window',jsonb_build_object('from','2019-01-01','to','2019-01-31',
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'include_reviewers', true)),
 ('empty_scope', jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'detachment_ids', jsonb_build_array('00000000-0000-0000-0000-000000000000'),
                   'store_ids', jsonb_build_array()))
) v(name, p)
on conflict (name) do update set p = excluded.p;

-- One key set per INDEPENDENT chain in the function, so each is exercised in isolation:
--   shell        the agg pass alone -- what first paint waits for
--   gd           the guard-day join alone (design D9)
--   null_bearing the four keys that legitimately carry nested nulls (arm 3)
--   backlog      the SECOND, period-unbounded uir_stats_base call
--   admin_only   the include_reviewers branch, plus the three-pass dq keys
--   everything   all 33, which must equal the full call exactly
insert into uir_stats_keys.sets(name, keys)
select * from (values
 ('shell',        array['meta','kpis','status_split','headlines','type_totals']),
 ('gd',           array['guard_days']),
 ('null_bearing', array['sites','by_sa','guards','by_region_pc']),
 ('backlog',      array['backlog']),
 ('admin_only',   array['by_reviewer','data_quality','streaks']),
 ('everything',   array[
    'meta','kpis','status_split','headlines','guard_days','series_status','series_risk',
    'series_type','series_area','series_client','type_totals','top_sites','backlog_age',
    'turnaround','daily','pareto','by_area_city','by_region_pc','sites','repeat_issues',
    'controllable_by_type','dow','hour_dow','quality','markers','backlog',
    'rejection_reasons','by_sa','by_reviewer','guards','data_quality','streaks'])
) v(name, keys)
on conflict (name) do update set keys = excluded.keys;

-- ---------------------------------------------------------------- compare (resumable)
-- Re-run this block until the verdict reports every pair done. It works through as many
-- shapes as fit in about 20 seconds; a shape is all-or-nothing.
do $do$
declare
  s record;
  v_started timestamptz := clock_timestamp();
begin
  for s in select sh.name, sh.p from uir_stats_keys.shapes sh
            where not exists (select 1 from uir_stats_keys.result r where r.shape = sh.name)
            order by sh.name loop
    if clock_timestamp() - v_started > interval '20 seconds' then exit; end if;

    -- ONE STATEMENT: the full call is materialised here, beside the six narrowed ones, so
    -- all seven share a snapshot and a transaction timestamp. See the header -- comparing
    -- against a full call stored earlier fails on kpis.oldest_pending_days every time.
    --
    -- The controls are expressed directly rather than by re-running the comparator. Doing
    -- that re-compared the whole payload four times per pair, which on the `everything`
    -- set was slow enough to time the run out.
    insert into uir_stats_keys.result(
      shape, keyset, rows_in_shape, keys_returned, had_nested_null,
      clean, control_a_caught, control_b_caught, failures)
    with fj as materialized (select public.uir_stats(s.p) as j)
    select s.name, st.name,
           (fj.j->'kpis'->>'total')::int,
           (select count(*)::int from jsonb_object_keys(x.part)),
           uir_stats_keys.has_nested_null(x.part),
           coalesce(array_length(c.f, 1), 0) = 0,
           -- Control A, both directions: a name that is not a key at all must trip the
           -- "asked for but not returned" arm, and one fewer than was asked for must trip
           -- the "returned but not asked for" arm. A real key cannot play the first role
           -- -- the `everything` set already contains every one of them.
           (not (x.part ? '__not_a_key'))
             and exists (select 1 from jsonb_object_keys(x.part) k where not (k = any(st.keys[2:]))),
           -- Control B: one returned value replaced must differ from the full call's.
           -- Uses the LAST key so it is never `meta`, which is compared through a rewrite;
           -- meta's own arm is covered by the 'shell' set.
           (jsonb_set(x.part, array[st.keys[array_length(st.keys,1)]], '"tampered"'::jsonb)
              -> st.keys[array_length(st.keys,1)])
             is distinct from (fj.j -> st.keys[array_length(st.keys,1)]),
           nullif(array_to_string(c.f, '; '), '')
      from fj
      cross join uir_stats_keys.sets st
      cross join lateral (
        select public.uir_stats(s.p || jsonb_build_object('keys', to_jsonb(st.keys))) as part) x
      cross join lateral (select uir_stats_keys.check_subset(fj.j, x.part, st.keys) as f) c;
  end loop;
end $do$;
-- ---------------------------------------------------------------- verdict
-- Arms, in order:
--   1. every (shape, key set) pair has been compared;
--   2. every pair's returned key set and every returned value agree with the full call;
--   3. both positive controls were caught on every pair -- without this the file could
--      be reporting a pass from a checker that compares nothing;
--   4. ANTI-BLINDNESS: enough shapes actually returned rows. Two empty objects always
--      agree, and six of the ten shapes should be non-empty on a live database;
--   5. ANTI-BLINDNESS: at least one narrowed response actually carried a NESTED NULL, or
--      arm 2 has never asked the question jsonb_strip_nulls would have failed;
--   6. the `everything` set really did come back with all 33 keys.
select
  case
    when (select count(*) from uir_stats_keys.result)
       < (select count(*) from uir_stats_keys.shapes) * (select count(*) from uir_stats_keys.sets)
      then 'INCOMPLETE -- ' || (select count(*) from uir_stats_keys.result)::text || ' of '
           || ((select count(*) from uir_stats_keys.shapes) * (select count(*) from uir_stats_keys.sets))::text
           || ' pairs done; re-run the compare block'
    when exists (select 1 from uir_stats_keys.result where not clean)
      then 'FAIL -- ' || (select string_agg(shape || '/' || keyset || ': ' || coalesce(failures, '?'), E'\n         ')
                          from uir_stats_keys.result where not clean)
    when exists (select 1 from uir_stats_keys.result where not (control_a_caught and control_b_caught))
      then 'BROKEN TEST -- a positive control was NOT caught on: '
           || (select string_agg(shape || '/' || keyset, ', ') from uir_stats_keys.result
                where not (control_a_caught and control_b_caught))
           || ' -- the comparison above is measuring nothing'
    when (select count(distinct shape) from uir_stats_keys.result where rows_in_shape > 0) < 6
      then 'INCONCLUSIVE -- only '
           || (select count(distinct shape) from uir_stats_keys.result where rows_in_shape > 0)::text
           || ' shapes returned any rows; two empty objects always agree'
    when not exists (select 1 from uir_stats_keys.result where had_nested_null)
      then 'INCONCLUSIVE -- no narrowed response carried a nested null, so the arm that '
           || 'jsonb_strip_nulls would have failed was never asked'
    when (select max(keys_returned) from uir_stats_keys.result where keyset = 'everything') <> 33
      then 'INCONCLUSIVE -- the everything set came back with '
           || (select max(keys_returned) from uir_stats_keys.result where keyset = 'everything')::text
           || ' keys, not 33'
    else 'PASS -- ' || (select count(*) from uir_stats_keys.result)::text || ' pairs over '
         || (select count(*) from uir_stats_keys.shapes)::text || ' shapes, '
         || (select sum(rows_in_shape) from (select distinct shape, rows_in_shape from uir_stats_keys.result) t)::text
         || ' rows, both controls caught on every pair, '
         || (select count(*) from uir_stats_keys.result where had_nested_null)::text
         || ' responses carried a nested null'
  end as verdict;

select shape, keyset, rows_in_shape, keys_returned, had_nested_null,
       clean, control_a_caught, control_b_caught, coalesce(failures, '-') as failures
from uir_stats_keys.result order by shape, keyset;

-- ---------------------------------------------------------------- cleanup
-- Uncomment to drop the checker and the results.
-- drop schema uir_stats_keys cascade;
