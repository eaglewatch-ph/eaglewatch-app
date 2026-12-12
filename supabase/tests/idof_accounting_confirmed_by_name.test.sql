-- Proof on idof_entries.accounting_confirmed_by_name (supabase/migrations/20261108100000_idof_accounting_confirmed_by_name.sql),
-- run by `supabase test db` as the real session roles (`set local role` + request.jwt.claims).
--
-- Under test: a nullable free-text column guarded by the CHECK idof_entries_accounting_confirmed_by_name_chk (NULL, or 1..120
-- characters after btrim). No grant / policy / trigger change, so an admin can write it and a non-admin (RLS) cannot.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(18);

-- ---- fixtures, created as the privileged connection --------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('b2b2b2b2-0000-4000-8000-0000000000a1', 'pgtap-idof-ack-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b2b2b2b2-0000-4000-8000-0000000000b1', 'pgtap-idof-ack-sa@pgtap.invalid',    'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'b2b2b2b2-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['sa'],    status = 'active' where id = 'b2b2b2b2-0000-4000-8000-0000000000b1';

insert into public.clients (id, name) values ('b2b2b2b2-0000-4000-8000-0000000000c1', 'pgTAP IDOF Ack-by Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('b2b2b2b2-0000-4000-8000-000000000001', 'pgTAP IDOF Ack-by D1', 'NCR', 'Pgtap City', 'b2b2b2b2-0000-4000-8000-0000000000c1', '2025-01-01');
insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date) values
  ('b2b2b2b2-0000-4000-8000-000000000101', 'b2b2b2b2-0000-4000-8000-000000000001', 'new', 'day', 'permanent', '2025-01-01'),
  ('b2b2b2b2-0000-4000-8000-000000000102', 'b2b2b2b2-0000-4000-8000-000000000001', 'new', 'day', 'permanent', '2025-01-01');

-- ---- schema shape ------------------------------------------------------------------------------------------------------
select has_column('public', 'idof_entries', 'accounting_confirmed_by_name', '#1 the column exists');
select col_type_is('public', 'idof_entries', 'accounting_confirmed_by_name', 'text', '#2 the column is text');
select col_is_null('public', 'idof_entries', 'accounting_confirmed_by_name', '#3 the column is nullable');
select is((select count(*)::int from pg_constraint
            where conrelid = 'public.idof_entries'::regclass and contype = 'c'
              and conname = 'idof_entries_accounting_confirmed_by_name_chk' and convalidated),
          1, '#4 the length CHECK exists and is validated');
select is((select accounting_confirmed_by_name from public.idof_entries where id = 'b2b2b2b2-0000-4000-8000-000000000101'),
          null::text, '#5 an existing row reads NULL (no backfill)');

-- ---- the CHECK, as the privileged connection ---------------------------------------------------------------------------
select throws_ok($$ update public.idof_entries set accounting_confirmed_by_name = '' where id = 'b2b2b2b2-0000-4000-8000-000000000101' $$,
                 '23514', null, '#6 an empty string is refused');
select throws_ok($$ update public.idof_entries set accounting_confirmed_by_name = '   ' where id = 'b2b2b2b2-0000-4000-8000-000000000101' $$,
                 '23514', null, '#7 a whitespace-only string is refused');
select throws_ok($$ update public.idof_entries set accounting_confirmed_by_name = repeat('x', 121) where id = 'b2b2b2b2-0000-4000-8000-000000000101' $$,
                 '23514', null, '#8 121 characters are refused');
select lives_ok($$ update public.idof_entries set accounting_confirmed_by_name = repeat('x', 120) where id = 'b2b2b2b2-0000-4000-8000-000000000101' $$,
                '#9 exactly 120 characters are accepted');
select lives_ok($$ update public.idof_entries set accounting_confirmed_by_name = 'Ana Reyes' where id = 'b2b2b2b2-0000-4000-8000-000000000101' $$,
                '#10 a normal name is accepted');
select lives_ok($$ update public.idof_entries set accounting_confirmed_by_name = null where id = 'b2b2b2b2-0000-4000-8000-000000000101' $$,
                '#11 NULL is accepted');

-- ===== as an admin ========================================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b2b2b2b2-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select results_eq($$ with u as (update public.idof_entries set accounting_confirmed_at = '2026-11-05', accounting_confirmed_by_name = 'Ana Reyes'
                                 where id = 'b2b2b2b2-0000-4000-8000-000000000102' returning 1) select count(*)::int from u $$,
                  $$ values (1) $$, '#12 an admin sets the acknowledged date together with a name');
select is((select accounting_confirmed_by_name from public.idof_entries where id = 'b2b2b2b2-0000-4000-8000-000000000102'),
          'Ana Reyes', '#13 the admin-written name reads back');
select throws_ok($$ update public.idof_entries set accounting_confirmed_by_name = repeat('y', 121) where id = 'b2b2b2b2-0000-4000-8000-000000000102' $$,
                 '23514', null, '#14 the CHECK also binds an admin');
select lives_ok($$ insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date, accounting_confirmed_at, accounting_confirmed_by_name)
                    values ('b2b2b2b2-0000-4000-8000-000000000201', 'b2b2b2b2-0000-4000-8000-000000000001', 'new', 'day', 'permanent', '2025-01-01',
                            '2026-11-05', 'Ben Cruz') $$, '#15 an admin inserts a line with a name');

-- ===== as a non-admin (SA): RLS still decides who may write idof_entries ==================================================
select set_config('request.jwt.claims', '{"sub":"b2b2b2b2-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select results_eq($$ with u as (update public.idof_entries set accounting_confirmed_by_name = 'Intruder'
                                 where id = 'b2b2b2b2-0000-4000-8000-000000000102' returning 1) select count(*)::int from u $$,
                  $$ values (0) $$, '#16 a non-admin update touches 0 rows (RLS)');
select throws_ok($$ insert into public.idof_entries (detachment_id, request_type, shift, accounting_confirmed_by_name)
                     values ('b2b2b2b2-0000-4000-8000-000000000001', 'new', 'day', 'Intruder') $$,
                 '42501', null, '#17 a non-admin insert is refused (RLS)');
reset role;
select is((select accounting_confirmed_by_name from public.idof_entries where id = 'b2b2b2b2-0000-4000-8000-000000000102'),
          'Ana Reyes', '#18 the SA attempt changed nothing');

select * from finish();
rollback;
