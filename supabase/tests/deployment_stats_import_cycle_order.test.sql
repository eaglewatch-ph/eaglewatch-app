-- Why the roster import must stamp AFTER it holds the row locks (PR 4 / #1623, migration 20261108120100; plan section 3c, Codex P1).
-- The statistics decide whether an import return `q` is a SECOND movement-in of a guard, or a duplicate of the exact assignment order `x`
-- that already closed the same leave, by whether another leave `y` was applied BETWEEN x and q: (y.moved_at <= x.moved_at) <> (y.moved_at <= q.changed_at).
-- Fixture, per guard: leave L1 (out, 17 Dec), exact assignment order x (in, 19 Dec), leave L2 filed through the RPC and applied at T_rpc = 22 Dec
-- 09:20 Manila (an INSERT entry in guard_movement_audit, like the real RPC), then the import's return q of L2 (the second leave cycle's return),
-- stamped T_q inside the run's span. Two stamps, over both branches of arm D (the inferred twin r_inf, no link; the filed return r_fil, linked):
--   * T_q BEFORE T_rpc (the PRE-FIX shape: the import stamped its flip with the transaction START, the RPC filed L2 and committed after that
--     start, and the import's UPDATE reached the guard later): y no longer separates x from q, q is dropped, movement_in = 1. This documents WHY
--     writers must stamp after the lock; it is the lost movement_in the migration removes.
--   * T_q AFTER T_rpc (what the fixed import writes: v_flip_at is taken after the locks, so it is later than any filing that committed first):
--     y separates, movement_in = 2 and movement_out = 2.
-- The import function itself is exercised in reseed_files_returns.test.sql (stamps, ordering) and in the sql-arm 20261108120000-gm-file-movement-race.mjs
-- (the real schedule). Synthetic fixtures only; everything rolls back. Run by `supabase test db`.
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

insert into auth.users (id, email, aud, role) values
  ('c7c7c7c7-0000-4000-8000-0000000000a1', 'pgtap-cyc-person@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('c7c7c7c7-0000-4000-8000-0000000000c1', 'pgtap-cyc client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('c7c7c7c7-0000-4000-8000-0000000000b1', 'pgtap-cyc detachment', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1');
create function pg_temp.g(n int) returns uuid language sql as $f$ select ('c7c7c7c7-0000-4000-8000-0000000002' || lpad(n::text, 2, '0'))::uuid $f$;
create function pg_temp.m(g int, k int) returns uuid language sql as $f$ select ('c7c7c7c7-0000-4000-8000-0000000' || lpad(g::text, 2, '0') || lpad(k::text, 3, '0'))::uuid $f$;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
  select pg_temp.g(n), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-0000000000b1', 'pgtap', 'cyc' || n from generate_series(1, 4) n;

-- the run whose span (09:00 - 10:00 Manila on 22 Dec) holds every import stamp below; the first run's window is run day - 6 (16 - 22 Dec)
insert into public.roster_import_runs (run_day, started_at, finished_at) values ('2026-12-22', '2026-12-22 01:00+00', '2026-12-22 02:00+00');

-- the entry guard_movement_audit keeps for a movement: the DB trigger wrote now(); replace it by the explicit instant
create function pg_temp.entry(p_movement uuid, p_op text, p_from text, p_to text, p_at timestamptz) returns void language plpgsql as $f$
begin
  delete from public.guard_movement_audit where movement_id = p_movement;
  insert into public.guard_movement_audit (movement_id, op, changed_by, changed_at, old_row, new_row)
  values (p_movement, p_op, 'c7c7c7c7-0000-4000-8000-0000000000a1', p_at,
          case when p_op = 'update' then jsonb_build_object('review_status', p_from) end, jsonb_build_object('review_status', p_to));
end $f$;
-- a person's applied movement (acknowledged), reviewed at p_at
create function pg_temp.app(p_id uuid, p_guard int, p_type text, p_prior text, p_eff date, p_at timestamptz, p_filed_applied boolean default false) returns void language plpgsql as $f$
begin
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, applied_to_status, prior_status, notes, created_at)
  values (p_id, pg_temp.g(p_guard), 'c7c7c7c7-0000-4000-8000-0000000000b1', p_type, p_eff, 'acknowledged', 'c7c7c7c7-0000-4000-8000-0000000000a1', p_at, true, p_prior, 'pgTAP cycle-order fixture',
          case when p_filed_applied then p_at else p_at - interval '1 hour' end);
  if p_filed_applied then perform pg_temp.entry(p_id, 'insert', null, 'acknowledged', p_at);   -- an RPC filing: applied by its INSERT
  else perform pg_temp.entry(p_id, 'update', 'pending', 'acknowledged', p_at); end if;          -- a queue acknowledge
end $f$;
-- the import's side: the status flip (no actor) stamped p_q and, when p_filed, the filed return linked to it (created_at = p_q)
create function pg_temp.import_return(p_guard int, p_ret uuid, p_q timestamptz, p_filed boolean) returns void language plpgsql as $f$
declare v_audit bigint;
begin
  insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at)
  values (pg_temp.g(p_guard), 'on_sick_leave', 'on_duty', null, p_q) returning id into v_audit;
  if p_filed then
    perform set_config('eaglewatch.return_audit_id', v_audit::text, true);
    insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewer_id, reviewed_at, applied_to_status, prior_status, notes, created_at)
    values (p_ret, pg_temp.g(p_guard), 'c7c7c7c7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-22', 'acknowledged',
            '00000000-0000-0000-0000-0000000005a5', '00000000-0000-0000-0000-0000000005a5', p_q, true, 'on_sick_leave',
            'Auto-filed by roster reseed — sheet moved status on_sick_leave → on_duty; sheet carries no dates, effective date = reseed run date', p_q);
    perform set_config('eaglewatch.return_audit_id', '', true);
  end if;
end $f$;

-- one scenario: guard p_g, import stamp p_q, linked (filed) or not (inferred)
create function pg_temp.scenario(p_g int, p_q timestamptz, p_filed boolean) returns void language plpgsql as $f$
begin
  perform pg_temp.app(pg_temp.m(p_g, 1), p_g, 'on_sick_leave', 'on_duty', '2026-12-17', '2026-12-17 00:00+00');          -- L1 (out)
  perform pg_temp.app(pg_temp.m(p_g, 2), p_g, 'assignment_order', 'on_sick_leave', '2026-12-19', '2026-12-19 02:00+00');  -- x: the exact return of L1 (in)
  perform pg_temp.app(pg_temp.m(p_g, 3), p_g, 'on_sick_leave', 'on_duty', '2026-12-22', '2026-12-22 01:20+00', true);     -- L2 filed through the RPC at T_rpc = 09:20 Manila
  perform pg_temp.import_return(p_g, pg_temp.m(p_g, 4), p_q, p_filed);                                                    -- q: the import's return of L2
end $f$;
select pg_temp.scenario(1, '2026-12-22 01:10+00', false);   -- inferred twin, stamped BEFORE T_rpc (pre-fix)
select pg_temp.scenario(2, '2026-12-22 01:30+00', false);   -- inferred twin, stamped AFTER T_rpc  (fixed)
select pg_temp.scenario(3, '2026-12-22 01:10+00', true);    -- filed return,  stamped BEFORE T_rpc (pre-fix)
select pg_temp.scenario(4, '2026-12-22 01:30+00', true);    -- filed return,  stamped AFTER T_rpc  (fixed)

-- the events of a guard: "<movement-in events> <movement-out events> <key kinds of the ins>"
create function pg_temp.ev(p_g int) returns text language sql as $f$
  select count(distinct e.event_key) filter (where e.target_status in ('on_duty', 'borrowed'))::text || ' '
      || count(distinct e.event_key) filter (where e.target_status not in ('on_duty', 'borrowed'))::text || ' '
      || coalesce(string_agg(distinct substr(e.event_key, 1, 1), '' order by substr(e.event_key, 1, 1)) filter (where e.target_status in ('on_duty', 'borrowed')), '-')
    from public._deployment_stat_event_rows(null, null) e where e.guard_id = pg_temp.g(p_g)
$f$;

-- controls: the fixtures are SEEN by the reader (a zero result proves nothing)
select is((select count(*)::int from public._deployment_stat_event_rows(null, null) e where e.guard_id = pg_temp.g(2) and e.event_key like 'm:%'), 3,
  'control: guard 2 (inferred twin) shows the three exact movement events L1, x and L2 (the inferred return is the r: event counted below)');
select is((select count(*)::int from public.roster_import_movements where movement_id in (pg_temp.m(3, 4), pg_temp.m(4, 4)) and status_audit_id is not null), 2,
  'control: the two filed returns (guards 3 and 4) are linked to their flips');
select is((select count(*)::int from public.roster_import_movements where movement_id in (pg_temp.m(1, 4), pg_temp.m(2, 4))), 0, 'control: the inferred twins (guards 1 and 2) are not filed at all');

-- inferred twin (r_inf)
select is(pg_temp.ev(1), '1 2 m', 'r_inf, import stamped BEFORE the RPC filing (pre-fix shape): the return is dropped: movement_in = 1 (only x), movement_out = 2. This is the lost movement_in');
select is(pg_temp.ev(2), '2 2 mr', 'r_inf, import stamped AFTER the RPC filing (fixed): L2 separates x from the return: movement_in = 2 (x and the inferred return), movement_out = 2');
-- filed return (r_fil)
select is(pg_temp.ev(3), '1 2 m', 'r_fil, import stamped BEFORE the RPC filing (pre-fix shape): the filed return is dropped too: movement_in = 1, movement_out = 2');
select is(pg_temp.ev(4), '2 2 m', 'r_fil, import stamped AFTER the RPC filing (fixed): movement_in = 2 (x and the filed return, both keyed m:), movement_out = 2');
-- the fixed shape counts exactly as many ins as outs-1+1: both cycles closed
select is((select count(*)::int from public._deployment_stat_event_rows(null, null) e where e.guard_id in (pg_temp.g(2), pg_temp.g(4)) and e.target_status in ('on_duty', 'borrowed')), 4,
  'fixed shape, both branches: four movement-ins in total (two per guard)');
select is((select count(*)::int from public._deployment_stat_event_rows(null, null) e where e.guard_id in (pg_temp.g(1), pg_temp.g(3)) and e.target_status in ('on_duty', 'borrowed')), 2,
  'pre-fix shape, both branches: only the two exact movement-ins survive (the import return is lost in each)');
-- the only difference between the pre-fix and the fixed shape is the import stamp: move it and the answer flips both ways
update public.employees_status_audit set changed_at = '2026-12-22 01:30+00' where employee_id = pg_temp.g(1) and changed_by is null;
select is(pg_temp.ev(1), '2 2 mr', 'moving ONLY the inferred twin''s stamp after T_rpc (guard 1) restores the second movement-in');
update public.employees_status_audit set changed_at = '2026-12-22 01:10+00' where employee_id = pg_temp.g(2) and changed_by is null;
select is(pg_temp.ev(2), '1 2 m', 'moving ONLY the inferred twin''s stamp before T_rpc (guard 2) loses it again');
-- reference points of the shape: a tie puts y BEFORE the return it ties with, so a stamp equal to T_rpc already separates
update public.employees_status_audit set changed_at = '2026-12-22 01:20+00' where employee_id = pg_temp.g(2) and changed_by is null;
select is(pg_temp.ev(2), '2 2 mr', 'a stamp EQUAL to the RPC filing''s separates too (a tie puts y before the return): only a strictly earlier stamp loses the movement_in');
select is((select count(*)::int from public.guard_movement_audit where movement_id = pg_temp.m(1, 3) and op = 'insert' and changed_at = '2026-12-22 01:20+00'), 1,
  'the RPC filing''s moment is its guard_movement_audit INSERT entry (T_rpc), exactly what the reader compares against');
select is((select count(*)::int from public._deployment_stat_event_rows(null, null) e where e.guard_id = pg_temp.g(1) and e.target_status not in ('on_duty', 'borrowed')), 2,
  'movement_out stays 2 whatever the import stamp is: L1 and L2 are both exact leaves');

select * from finish();
rollback;
