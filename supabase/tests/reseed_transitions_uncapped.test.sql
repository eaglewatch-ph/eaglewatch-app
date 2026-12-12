-- Proof that the roster import's report lists EVERY (from, to) status pair
-- (supabase/migrations/20261126100000_reseed_transitions_uncapped.sql). Run by `supabase test db`.
-- Before it, the statement that fills status_transitions ended in `LIMIT 40`, so a chunk with more than 40 distinct pairs lost its smallest.
--   1. a DRY RUN (p_apply false) over 62 matched guards whose (current status, sheet status) pairs are 60 DISTINCT pairs (> 40):
--      status_transitions has all 60 entries, equal to an independently computed distinct-pair list, ordered by n DESC, and the n's sum
--      to changes->'status'. Nothing is written.
--   2. the shape is unchanged: every entry is {from, to, n}; the 12-row samples stay bounded.
--   3. ACL, both SET clauses and the single-function invariant are unchanged; the body has no LIMIT 40 any more.
-- Synthetic fixtures only (deterministic uuids, pgtap guard codes 99005nn); everything rolls back. The function creates ON COMMIT DROP temp
-- tables, so the call in this single transaction is followed by dropping them.
begin;
create extension if not exists pgtap with schema extensions;
select plan(18);

-- ---- fixtures ------------------------------------------------------------------------------------------------------
insert into public.clients (id, name) values ('d5d5d5d5-0000-4000-8000-0000000000c1', 'pgtap-rtu client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('d5d5d5d5-0000-4000-8000-0000000000b1', 'pgtap-rtu detachment 1', 'NCR', 'Pgtap City', 'd5d5d5d5-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1');

-- 12 non-terminal statuses = 132 ordered (from, to) pairs; the first 60 (by from, then to) are the sheet's moves. Guard 1 of the first pair
-- gets two more guards on the same pair, so that pair has n = 3 and the list's ORDER BY n DESC has something to order.
create temp table t_st (i int primary key, s text);
insert into t_st values
  (1, 'on_duty'), (2, 'borrowed'), (3, 'on_sick_leave'), (4, 'on_emergency_leave'), (5, 'on_vacation_leave'), (6, 'on_maternity_leave'),
  (7, 'on_paternity_leave'), (8, 'on_training_leave'), (9, 'suspended'), (10, 'under_investigation'), (11, 'reserve'), (12, 'floating');

create temp table t_pairs as
  select row_number() over (order by a.i, b.i)::int as k, a.s as from_s, b.s as to_s
    from t_st a join t_st b on b.i <> a.i
   order by a.i, b.i
   limit 60;

-- guard n: pairs 1..60 one guard each (n = k), plus guards 61 and 62 on pair 1
create temp table t_g (n int primary key, id uuid, code text, from_s text, to_s text);
insert into t_g
  select n, format('d5d5d5d5-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid, '99005' || lpad(n::text, 2, '0'), p.from_s, p.to_s
    from generate_series(1, 62) n
    join t_pairs p on p.k = case when n <= 60 then n else 1 end;

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, start_date)
  select g.id, 'guard', g.from_s, 'd5d5d5d5-0000-4000-8000-0000000000b1', 'pgtap', 'rtu' || g.n, g.code, current_date - 400
    from t_g g;

create temp table t_pre as
  select (select count(*) from public.employees_status_audit where employee_id in (select id from t_g)) as audits,
         (select count(*) from public.guard_movement_reports where guard_id in (select id from t_g)) as movements;

select is((select count(*)::int from t_g g join public.employees e on e.id = g.id and e.status = g.from_s), 62, 'fixture: 62 guards exist, each on its starting status');
select is((select count(*)::int from (select distinct from_s, to_s from t_g) d), 60, 'fixture: the sheet moves them through 60 distinct (from, to) pairs (more than the old LIMIT 40)');

-- ---- 1. the dry run -------------------------------------------------------------------------------------------------
create temp table t_res (k text primary key, r jsonb);
insert into t_res
  select 'dry', public._reseed_employees_run(
    (select jsonb_agg(jsonb_build_object('guard_code', code, 'status', to_s) order by n) from t_g), false);
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;

select is((select jsonb_array_length(r->'status_transitions') from t_res where k = 'dry'), 60, 'dry run: status_transitions lists all 60 pairs, not 40');
select is((select jsonb_array_length(r->'status_transitions') from t_res where k = 'dry'),
  (select count(*)::int from (select distinct e.status, g.to_s from t_g g join public.employees e on e.id = g.id where g.to_s is distinct from e.status) d),
  'dry run: the list length equals the independently computed distinct-pair count');
select is((select (r->'changes'->>'status')::int from t_res where k = 'dry'), 62, 'dry run: changes->status counts all 62 flips');
select is((select sum((x->>'n')::int)::int from t_res, jsonb_array_elements(r->'status_transitions') x where k = 'dry'),
  (select (r->'changes'->>'status')::int from t_res where k = 'dry'),
  'dry run: the n of the listed pairs sum to changes->status (nothing dropped)');
select is((select count(*)::int from (
    select x->>'from' as f, x->>'to' as t, (x->>'n')::int as n from t_res, jsonb_array_elements(r->'status_transitions') x where k = 'dry'
    except
    select from_s, to_s, count(*)::int from t_g group by from_s, to_s) d),
  0, 'dry run: every listed {from, to, n} is a seeded pair with its exact count');
select is((select count(*)::int from (
    select from_s, to_s, count(*)::int from t_g group by from_s, to_s
    except
    select x->>'from', x->>'to', (x->>'n')::int from t_res, jsonb_array_elements(r->'status_transitions') x where k = 'dry') d),
  0, 'dry run: every seeded pair is listed (none dropped)');
select is((select x from t_res, jsonb_array_elements(r->'status_transitions') with ordinality as o(x, i) where k = 'dry' and o.i = 1),
  (select jsonb_build_object('from', from_s, 'to', to_s, 'n', 3) from t_pairs where k = 1),
  'dry run: the largest pair (n = 3) comes first, shape {from, to, n}');
select is((select count(*)::int from (
    select (x->>'n')::int as n, lag((x->>'n')::int) over (order by o.i) as prev
      from t_res, jsonb_array_elements(r->'status_transitions') with ordinality as o(x, i) where k = 'dry') s
   where prev < n),
  0, 'dry run: the list is ordered by n DESC');
select is((select jsonb_array_length(r->'samples'->'status') from t_res where k = 'dry'), 12, 'dry run: the status samples are still bounded to 12');
select is((select count(*)::int from public.employees_status_audit where employee_id in (select id from t_g)), (select audits::int from t_pre), 'dry run: no audit row written');
select is((select count(*)::int from t_g g join public.employees e on e.id = g.id and e.status = g.from_s), 62, 'dry run: no guard status changed');

-- ---- 2. the body, ACL and settings ----------------------------------------------------------------------------------
select ok((select p.prosrc not like '%LIMIT 40%' from pg_proc p where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure),
  'the function body no longer carries LIMIT 40');
select is((select p.prosecdef from pg_proc p where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure), true, 'the reseed function is still SECURITY DEFINER');
select is((select array_agg(c order by c) from pg_proc p, unnest(p.proconfig) c where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure),
  array['search_path=public', 'statement_timeout=600s'], 'both SET clauses (search_path, statement_timeout) are still pinned');
select is((select array_agg(a::text order by a::text) from pg_proc p, unnest(p.proacl) a where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure),
  array['postgres=X/postgres', 'service_role=X/postgres'], 'the reseed function ACL is exactly postgres + service_role');
select is((select count(*)::int from pg_proc p where p.proname = '_reseed_employees_run' and p.pronamespace = 'public'::regnamespace), 1, 'there is still exactly one _reseed_employees_run');

select * from finish();
rollback;
