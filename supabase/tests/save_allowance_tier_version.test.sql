-- Allow + deny proof for public.save_allowance_tier_version(date, jsonb, int) (migration 20270131183150, issue #3185 item 1),
-- executed as the REAL session roles (`set local role` + request.jwt.claims). Run by `supabase test db`.
--   ALLOW : a super_admin saves -> the old version is closed at the chosen date, the new one is open, version + 1, created_by = the caller;
--           a department_manager saves too. Both mirror canEditSettings (lib/admin-rbac/access.ts).
--   MOVE  : (migration 20270319100000) a date earlier than a version set to start later is saved; that version is left empty and
--           the one in use ends at the new date; a date before the one in use starts is still refused. The failure caught: a
--           version scheduled with a too-late date could never be corrected.
--   FLOOR : with no version in use today, a date before the last finished version's end is refused and that end itself is
--           accepted. The failure caught: a save shortened finished versions, changing allowances for dates already past.
--   DENY  : an ordinary admin (admin role only), a guard (42501, nothing changed) and anon (no EXECUTE). The function is also the only
--           write path: an ordinary admin's direct INSERT / UPDATE on allowance_tiers is refused. The failure caught: an ordinary admin
--           could save tier schedules the app reserves for Super Admins and Department Managers (the old "admin write" policy and an
--           is_admin_tier()-only check admitted any active admin).
--   ATOMIC: a refused save (empty, duplicate threshold, negative amount, blank field, date before the version in use) raises 22023 and the
--           open version is STILL open. The failure caught: a failed insert left no open tier version, so supervisor allowance had
--           no schedule. The last arm fails AFTER the old version was closed (an out-of-range threshold breaks the insert), so it
--           proves the close is rolled back with it, not only that validation runs first.
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(50);

insert into auth.users (id, email, aud, role) values
  ('31850000-0000-4000-8000-0000000000a1', 'pgtap-sat-superadmin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('31850000-0000-4000-8000-0000000000b1', 'pgtap-sat-manager@pgtap.invalid', 'authenticated', 'authenticated'),
  ('31850000-0000-4000-8000-0000000000c1', 'pgtap-sat-ordinary-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('31850000-0000-4000-8000-0000000000d1', 'pgtap-sat-guard@pgtap.invalid', 'authenticated', 'authenticated');
-- a1 = super_admin (the fixture every existing arm saves as), b1 = department_manager, c1 = ordinary admin (admin role only)
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = '31850000-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['department_manager', 'admin'], status = 'active' where id = '31850000-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['admin'], status = 'active' where id = '31850000-0000-4000-8000-0000000000c1';
update public.profiles set roles = array['guard'], status = 'active' where id = '31850000-0000-4000-8000-0000000000d1';

-- a known starting schedule: version 7, open and in use since 2025-01-01, two tiers
delete from public.allowance_tiers;
insert into public.allowance_tiers (version, effective_from, effective_to, threshold, amount, per_guard_addl)
values (7, '2025-01-01', null, 5, 1000, 100), (7, '2025-01-01', null, 10, 2000, 100);

create function pg_temp.open_versions() returns text language sql stable as
  $$ select coalesce(string_agg(distinct version::text, ','), '') from public.allowance_tiers where effective_to is null $$;
create function pg_temp.n_rows() returns bigint language sql stable as $$ select count(*) from public.allowance_tiers $$;

select ok(has_function_privilege('authenticated', 'public.save_allowance_tier_version(date, jsonb, int)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.save_allowance_tier_version(date, jsonb, int)', 'EXECUTE'),
  'EXECUTE: authenticated may, anon may not');
select ok((select prosecdef and proconfig @> array['search_path=""'] from pg_proc where oid = 'public.save_allowance_tier_version(date, jsonb, int)'::regprocedure),
  'SECURITY DEFINER with an empty search_path');
-- the failure caught: a leftover write policy or table grant lets an ordinary admin write the tiers around the function
select ok(not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'allowance_tiers' and cmd <> 'SELECT'),
  'allowance_tiers has no write policy left (the function is the only write path)');
select ok(not has_table_privilege('authenticated', 'public.allowance_tiers', 'INSERT')
          and not has_table_privilege('authenticated', 'public.allowance_tiers', 'UPDATE')
          and not has_table_privilege('authenticated', 'public.allowance_tiers', 'DELETE')
          and not has_table_privilege('anon', 'public.allowance_tiers', 'INSERT')
          and not has_table_privilege('anon', 'public.allowance_tiers', 'UPDATE')
          and not has_table_privilege('anon', 'public.allowance_tiers', 'DELETE'),
  'authenticated and anon hold no INSERT / UPDATE / DELETE on allowance_tiers');

-- DENY: an ordinary admin (admin role only) - the app reserves tier edits for Super Admins and Department Managers
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"31850000-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select throws_ok($$ select public.save_allowance_tier_version('2027-02-01', '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 7) $$,
  '42501', null, 'an ordinary admin: refused with 42501 (an ordinary admin could save tier schedules the app reserves for Super Admins and Department Managers)');
select throws_ok($$ insert into public.allowance_tiers (version, effective_from, effective_to, threshold, amount, per_guard_addl)
                    values (99, '2026-01-01', '2026-02-01', 3, 500, 100) $$,
  '42501', null, 'an ordinary admin: a direct INSERT on allowance_tiers is refused');
select throws_ok($$ update public.allowance_tiers set amount = 1 $$,
  '42501', null, 'an ordinary admin: a direct UPDATE on allowance_tiers is refused');
select is((select count(*) from public.allowance_tiers), 2::bigint, 'an ordinary admin can still READ the tiers (the read policy and SELECT stay)');
reset role;
select is(pg_temp.open_versions(), '7', 'an ordinary admin''s refused save changed nothing: version 7 is still the open one');
select is(pg_temp.n_rows(), 2::bigint, 'an ordinary admin''s refused writes changed nothing: still two rows');
select is((select string_agg(amount::text, ',' order by threshold) from public.allowance_tiers), '1000.00,2000.00', 'an ordinary admin''s refused UPDATE left every amount alone');

-- DENY: a guard
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"31850000-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
select throws_ok($$ select public.save_allowance_tier_version('2027-02-01', '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 7) $$,
  '42501', null, 'a guard: refused with 42501');
reset role;
select is(pg_temp.open_versions(), '7', 'a guard''s refused save changed nothing: version 7 is still the open one');
select is(pg_temp.n_rows(), 2::bigint, 'a guard''s refused save changed nothing: still two rows');

-- DENY: anon holds no EXECUTE
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select public.save_allowance_tier_version('2027-02-01', '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 7) $$,
  '42501', null, 'anon: no EXECUTE');
reset role;

-- REFUSED saves by a super admin: each raises 22023 (or breaks the insert) and leaves version 7 open
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"31850000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select public.save_allowance_tier_version('2027-02-01', '[]'::jsonb, 7) $$, '22023', 'At least one tier is required.', 'no rows: refused');
select throws_ok($$ select public.save_allowance_tier_version('2027-02-01', '[{"threshold":3,"amount":500,"per_guard_addl":100},{"threshold":3,"amount":600,"per_guard_addl":100}]'::jsonb, 7) $$,
  '22023', 'Two tiers have the same guard count.', 'a duplicate threshold: refused');
select throws_ok($$ select public.save_allowance_tier_version('2027-02-01', '[{"threshold":3,"amount":-1,"per_guard_addl":100}]'::jsonb, 7) $$,
  '22023', null, 'a negative amount: refused');
select throws_ok($$ select public.save_allowance_tier_version('2027-02-01', '[{"threshold":-3,"amount":500,"per_guard_addl":100}]'::jsonb, 7) $$,
  '22023', null, 'a negative threshold: refused');
select throws_ok($$ select public.save_allowance_tier_version('2027-02-01', '[{"threshold":3,"amount":500}]'::jsonb, 7) $$,
  '22023', null, 'a missing per_guard_addl: refused (never stored as 0)');
select throws_ok($$ select public.save_allowance_tier_version('2027-02-01', '[{"threshold":3,"amount":null,"per_guard_addl":100}]'::jsonb, 7) $$,
  '22023', null, 'a null amount: refused (never stored as 0)');
select throws_ok($$ select public.save_allowance_tier_version('2024-12-31', '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 7) $$,
  '22023', 'The start date is before the current tiers start.', 'a date before the version in use starts: refused');
select throws_ok($$ select public.save_allowance_tier_version('2027-02-01', '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 6) $$,
  '22023', 'The tier schedule was changed since this page was opened. Reload the page and try again.', 'a stale editor (opened on version 6, the open one is 7): refused');
select throws_ok($$ select public.save_allowance_tier_version(null, '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 7) $$,
  '22023', null, 'no date: refused');
select throws_ok($$ select public.save_allowance_tier_version('infinity', '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 7) $$,
  '22023', 'Choose the date the new tiers start.', 'an infinite date: refused (it would block every later finite start)');
-- passes validation, then breaks the INSERT (threshold is an int) after the old version was already closed in this call
select throws_ok($$ select public.save_allowance_tier_version('2027-02-01', '[{"threshold":99999999999,"amount":500,"per_guard_addl":100}]'::jsonb, 7) $$,
  '22003', null, 'an insert that fails after the close: raises');
reset role;
select is(pg_temp.open_versions(), '7', 'after every refused save, version 7 is STILL the open one (the close rolled back with the failed insert)');
select is((select count(*) from public.allowance_tiers where version = 7 and effective_to is null), 2::bigint, 'version 7 still has both of its rows open');
select is(pg_temp.n_rows(), 2::bigint, 'no refused save left a row behind');

-- ALLOW: a super admin saves
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"31850000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select public.save_allowance_tier_version('2027-02-01', '[{"threshold":3,"amount":500,"per_guard_addl":50},{"threshold":8,"amount":900,"per_guard_addl":75.5}]'::jsonb, 7)),
  8, 'a super admin save returns the next version (7 + 1)');
reset role;
select is((select string_agg(distinct effective_to::text, ',') from public.allowance_tiers where version = 7), '2027-02-01', 'the old version is closed at the chosen date');
select is(pg_temp.open_versions(), '8', 'the new version is the only open one');
select is((select string_agg(threshold || ':' || amount || ':' || per_guard_addl, ',' order by threshold) from public.allowance_tiers where version = 8),
  '3:500.00:50.00,8:900.00:75.50', 'the new rows hold exactly what was sent');
select is((select count(*) from public.allowance_tiers where version = 8 and created_by = '31850000-0000-4000-8000-0000000000a1' and effective_from = '2027-02-01'), 2::bigint,
  'the new rows are stamped with the caller and the start date');

-- REFUSED: no open version (a half-written older save left only closed history), start inside the last closed version
update public.allowance_tiers set effective_to = '2027-03-01' where version = 8;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"31850000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select public.save_allowance_tier_version('2027-02-15', '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, null) $$,
  '22023', 'The start date is before the previous tiers end.', 'closed-only history: a start before the last end is refused (no overlapping schedules)');
reset role;

-- ALLOW: a department manager saves (the closed-only history above: no open version, expected NULL, start on the last end date)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"31850000-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select is((select public.save_allowance_tier_version('2027-03-01', '[{"threshold":4,"amount":700,"per_guard_addl":60}]'::jsonb, null)),
  9, 'a department manager save returns the next version (8 + 1)');
reset role;
select is((select count(*) from public.allowance_tiers where version = 9 and effective_to is null and created_by = '31850000-0000-4000-8000-0000000000b1'), 1::bigint,
  'the department manager''s version is open and stamped with the caller');

-- MOVE: the floor depends on today, so these schedules are dated relative to today in PHT (offsets in days).
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;
-- version:from:to per version
create function pg_temp.schedule() returns text language sql stable as $$
  select string_agg(version || ':' || (effective_from - pg_temp.today()) || ':' || coalesce((effective_to - pg_temp.today())::text, 'open'), ' ' order by version)
    from (select distinct version, effective_from, effective_to from public.allowance_tiers) v $$;
-- days from p_from to 400 days out that are not covered by exactly one version
create function pg_temp.bad_days(p_from int) returns bigint language sql stable as $$
  select count(*) from generate_series(p_from, 400) as g(n)
   where (select count(distinct version) from public.allowance_tiers
           where effective_from <= pg_temp.today() + n and (effective_to is null or pg_temp.today() + n < effective_to)) <> 1 $$;

-- 1 finished, 2 already empty, 3 in use (ends where 4 starts), 4 set to start later
delete from public.allowance_tiers;
insert into public.allowance_tiers (version, effective_from, effective_to, threshold, amount, per_guard_addl)
select v, pg_temp.today() + f, pg_temp.today() + t, 5, 1000, 100
  from (values (1, -400, -100), (2, 50, 50), (3, -100, 30), (4, 30, null::int)) as s(v, f, t);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"31850000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select public.save_allowance_tier_version((now() at time zone 'Asia/Manila')::date - 101, '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 4) $$,
  '22023', 'The start date is before the current tiers start.', 'a later version waiting: a date before the version in use starts is still refused');
reset role;
select is(pg_temp.schedule(), '1:-400:-100 2:50:50 3:-100:30 4:30:open', 'that refused save changed nothing');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"31850000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select public.save_allowance_tier_version((now() at time zone 'Asia/Manila')::date + 10, '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 4)),
  5, 'a date earlier than the later version''s start is saved');
reset role;
select is(pg_temp.schedule(), '1:-400:-100 2:50:50 3:-100:10 4:30:30 5:10:open',
  'the version in use ends at the new date, the later one is left empty, the finished and empty ones are untouched');
select is(pg_temp.bad_days(-100), 0::bigint, 'exactly one version covers each date from the start of the version in use (no gap, no overlap)');

-- two versions set to start later, the new date before both
delete from public.allowance_tiers;
insert into public.allowance_tiers (version, effective_from, effective_to, threshold, amount, per_guard_addl)
select v, pg_temp.today() + f, pg_temp.today() + t, 5, 1000, 100
  from (values (1, -100, 30), (2, 30, 60), (3, 60, null::int)) as s(v, f, t);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"31850000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select public.save_allowance_tier_version((now() at time zone 'Asia/Manila')::date + 5, '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 3)),
  4, 'a date before two later versions is saved');
reset role;
select is(pg_temp.schedule(), '1:-100:5 2:30:30 3:60:60 4:5:open', 'both later versions are left empty');
select is(pg_temp.bad_days(-100), 0::bigint, 'still exactly one version per date');

-- no version in use today: 7 ended yesterday and left none open (a half-written older save), then 8 is saved to start tomorrow
delete from public.allowance_tiers;
insert into public.allowance_tiers (version, effective_from, effective_to, threshold, amount, per_guard_addl)
values (7, pg_temp.today() - 100, pg_temp.today() - 1, 5, 1000, 100);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"31850000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select public.save_allowance_tier_version((now() at time zone 'Asia/Manila')::date + 1, '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, null)),
  8, 'no version in use: the recovery save starting tomorrow is saved');
select throws_ok($$ select public.save_allowance_tier_version((now() at time zone 'Asia/Manila')::date - 10, '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 8) $$,
  '22023', 'The start date is before the previous tiers end.', 'no version in use: a date before the finished version''s end is refused');
reset role;
select is(pg_temp.schedule(), '7:-100:-1 8:1:open', 'that refused save left the finished version''s dates alone');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"31850000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select public.save_allowance_tier_version((now() at time zone 'Asia/Manila')::date - 1, '[{"threshold":3,"amount":500,"per_guard_addl":100}]'::jsonb, 8)),
  9, 'no version in use: the finished version''s end date itself is accepted');
reset role;
select is(pg_temp.schedule(), '7:-100:-1 8:1:1 9:-1:open', 'the finished version is untouched and the scheduled one is left empty');

select * from finish();
rollback;
