-- Proof for public.dtr_entries_with_home_store_dayoffs (migration 20270118130200, #2950 / PR #3021 round 3), executed as the REAL session roles
-- (`set local role` + request.jwt.claims). Run by `supabase test db`. Everything rolls back; synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Fixtures: detachments H, X; stores SH (at H), SX (at X); SA of H, SA of X (the detachment_supervisors trigger mirrors each into sa_store_assignments for the site's stores), an admin.
--   dtr rows (window 2026-11-01..30)  701 @H worked 11-03 · 702 @X worked 11-03 · 703 no-post Day-Off, home SH 11-04 · 704 no-post Day-Off, home SX 11-04
--             705 no-post Day-Off, no store 11-04 · 706 Day-Off home SH, 12-02 (outside the window) · 707 null-detachment 'present', home SH 11-05
begin;
create extension if not exists pgtap with schema extensions;
select plan(13);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.s(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000e' || lpad(n::text, 4, '0'))::uuid $$;
-- ids (last three digits) the function returns for a site array, in the order returned
create function pg_temp.got(p_ids uuid[]) returns text language sql stable as $$
  select coalesce(string_agg(right(x ->> 'id', 3), ',' order by o), '')
    from jsonb_array_elements(public.dtr_entries_with_home_store_dayoffs(p_ids, '2026-11-01', '2026-11-30')) with ordinality t(x, o) $$;
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.s(int), pg_temp.got(uuid[]), pg_temp.st(text) to public;

-- users: 1 SA of H · 2 SA of X · 3 admin
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-dhs-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 3) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['sa','supervisor'], status = 'active' where id in (pg_temp.u(1), pg_temp.u(2));
update public.profiles set roles = array['admin'],           status = 'active' where id = pg_temp.u(3);

insert into public.clients (id, name) values ('27300000-0000-4000-8000-0000000c0001', 'pgTAP DHS client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP DHS H', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP DHS X', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0001', '2025-01-01');
insert into public.stores (id, name, area, client_id, detachment_id) values
  (pg_temp.s(1), 'pgTAP DHS store SH', 'NCR', null, pg_temp.d(1)),
  (pg_temp.s(2), 'pgTAP DHS store SX', 'NCR', null, pg_temp.d(2));
insert into public.employees (id, employee_type, status, user_id, linked_user_ids, full_name)
values (pg_temp.e(1), 'sa', 'on_duty', pg_temp.u(1), '{}'::uuid[], 'pgTAP SA H'), (pg_temp.e(2), 'sa', 'on_duty', pg_temp.u(2), '{}'::uuid[], 'pgTAP SA X');
-- one guard per row: dtr_entries is unique on (guard_id, work_date)
insert into public.employees (id, employee_type, status, linked_user_ids, full_name, guard_code)
select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[], 'pgTAP Guard ' || n, 'DHS-' || n from generate_series(21, 27) n;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(1), 'Security Assistant'),
  (pg_temp.d(2), pg_temp.e(2), 'Security Assistant');

-- Triggers off for fixtures only (the DTR derivation triggers are not under test and would rewrite the fixture rows).
set local session_replication_role = replica;
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status) values
  ('27300000-0000-4000-8000-000000000701', pg_temp.e(21), pg_temp.d(1), null,        '2026-11-03', 'present'),
  ('27300000-0000-4000-8000-000000000702', pg_temp.e(22), pg_temp.d(2), null,        '2026-11-03', 'present'),
  ('27300000-0000-4000-8000-000000000703', pg_temp.e(23), null,         pg_temp.s(1), '2026-11-04', 'day_off'),
  ('27300000-0000-4000-8000-000000000704', pg_temp.e(24), null,         pg_temp.s(2), '2026-11-04', 'day_off'),
  ('27300000-0000-4000-8000-000000000705', pg_temp.e(25), null,         null,         '2026-11-04', 'day_off'),
  ('27300000-0000-4000-8000-000000000706', pg_temp.e(26), null,         pg_temp.s(1), '2026-12-02', 'day_off'),
  ('27300000-0000-4000-8000-000000000707', pg_temp.e(27), null,         pg_temp.s(1), '2026-11-05', 'present');
set local session_replication_role = origin;

-- ---- shape and grants -------------------------------------------------------------------------------------------------------
select is((select (not prosecdef and provolatile = 's' and exists (select 1 from unnest(proconfig) c where c in ('search_path=""', 'search_path=')))
             from pg_proc where oid = 'public.dtr_entries_with_home_store_dayoffs(uuid[], date, date)'::regprocedure),
  true, 'the function is SECURITY INVOKER (the row policies decide), STABLE, with search_path pinned to empty');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a
            where p.oid = 'public.dtr_entries_with_home_store_dayoffs(uuid[], date, date)'::regprocedure and a.grantee = 0), 0, 'EXECUTE is not granted to PUBLIC');
select is(has_function_privilege('anon', 'public.dtr_entries_with_home_store_dayoffs(uuid[], date, date)', 'execute'), false, 'anon cannot execute it');
select is(has_function_privilege('authenticated', 'public.dtr_entries_with_home_store_dayoffs(uuid[], date, date)', 'execute'), true, 'authenticated can execute it');

-- ---- ALLOW: the SA of H ---------------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"27300000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is(pg_temp.got(array[pg_temp.d(1)]), '701,703',
  'the SA of H gets H''s own entry and the no-post Day-Off whose home store is at H; not the out-of-window Day-Off (706) nor the non-Day-Off null-detachment row (707)');
select is((select x -> 'home_detachment_id' = to_jsonb(pg_temp.d(1)) and x #>> '{employees,full_name}' = 'pgTAP Guard 23' and x #>> '{employees,guard_code}' = 'DHS-23'
             from jsonb_array_elements(public.dtr_entries_with_home_store_dayoffs(array[pg_temp.d(1)], '2026-11-01', '2026-11-30')) x where x ->> 'id' like '%703'),
  true, 'the Day-Off carries its home site and the guard''s name and code');
select is((select x -> 'home_detachment_id' = 'null'::jsonb and x ->> 'detachment_id' = pg_temp.d(1)::text
             from jsonb_array_elements(public.dtr_entries_with_home_store_dayoffs(array[pg_temp.d(1)], '2026-11-01', '2026-11-30')) x where x ->> 'id' like '%701'),
  true, 'an own-site entry has no home_detachment_id');

-- ---- DENY: a viewer without the site gets neither kind ------------------------------------------------------------------------
select is(pg_temp.got(array[pg_temp.d(1), pg_temp.d(2)]), '701,703', 'asking for X as well adds nothing: the SA of H cannot read X''s entry (702) or the Day-Off homed at X (704)');
select is(pg_temp.got(array[pg_temp.d(2)]), '', 'the SA of H asking for X only gets nothing: the Day-Off 703 is homed at H, which is not in the array');
select set_config('request.jwt.claims', '{"sub":"27300000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.got(array[pg_temp.d(1)]), '', 'the SA of X asking for H gets neither H''s entry nor its Day-Off');
select is(pg_temp.got(array[pg_temp.d(2)]), '702,704', 'the SA of X gets X''s entry and the Day-Off homed at X');

-- ---- admin tier: every site, but a Day-Off only under its own home site; no store / null array = nothing --------------------------
select set_config('request.jwt.claims', '{"sub":"27300000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.got(array[pg_temp.d(1), pg_temp.d(2)]) || '|' || pg_temp.got(array[pg_temp.d(1)]) || '|' || pg_temp.got(null), '701,702,703,704|701,703|',
  'an admin gets both sites'' rows; for H alone the Day-Off homed at X (704) is excluded; the no-store Day-Off (705) is never returned; a null array gives nothing');

-- ---- anon -------------------------------------------------------------------------------------------------------------------
set local role anon;
select is(pg_temp.st($q$select public.dtr_entries_with_home_store_dayoffs(array[gen_random_uuid()], '2026-11-01', '2026-11-30')$q$), '42501', 'anon is refused (42501)');

select finish();
rollback;
