-- Proof on idof_entries.accounting_informed_by (supabase/migrations/20261106130000_idof_accounting_informed_by.sql), run by
-- `supabase test db` as the real session roles (`set local role` + request.jwt.claims), never as the privileged connection alone.
--
-- Under test: idof_entries_stamp_informed_by_trg, a SECURITY INVOKER BEFORE INSERT OR UPDATE OF accounting_informed_at,
-- accounting_informed_by trigger. The acting user (JWT sub, only when the JWT role is `authenticated`) is stamped whenever
-- accounting_informed_at is set or changed; clearing the date clears the actor; an unchanged date keeps the stored actor; a
-- client-supplied value is always overwritten; service_role / no-JWT writes stamp NULL; deleting the stamped user's profile (the
-- ON DELETE SET NULL referential action, which is itself an UPDATE OF accounting_informed_by) clears the actor and keeps the date.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(48);

-- ---- fixtures, created as the privileged connection --------------------------------------------------------------------
-- handle_new_user() creates each profile; roles / status are set by hand.
insert into auth.users (id, email, aud, role) values
  ('a1a1a1a1-0000-4000-8000-0000000000a1', 'pgtap-idof-admin-a@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000a2', 'pgtap-idof-admin-b@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000b1', 'pgtap-idof-sa@pgtap.invalid',      'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000a3', 'pgtap-idof-admin-c@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000a4', 'pgtap-idof-admin-d@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active'
 where id in ('a1a1a1a1-0000-4000-8000-0000000000a1', 'a1a1a1a1-0000-4000-8000-0000000000a2',
              'a1a1a1a1-0000-4000-8000-0000000000a3', 'a1a1a1a1-0000-4000-8000-0000000000a4');
update public.profiles set roles = array['sa'], status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000b1';

insert into public.clients (id, name) values ('a1a1a1a1-0000-4000-8000-0000000000c1', 'pgTAP IDOF Sent-by Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('a1a1a1a1-0000-4000-8000-000000000001', 'pgTAP IDOF Sent-by D1', 'NCR', 'Pgtap City', 'a1a1a1a1-0000-4000-8000-0000000000c1', '2025-01-01');
-- Row 1: no informed date. Row 2: informed 2026-11-01 (stamped by admin A below). Row 3: the service-role / privileged rows.
insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date) values
  ('a1a1a1a1-0000-4000-8000-000000000101', 'a1a1a1a1-0000-4000-8000-000000000001', 'new', 'day', 'permanent', '2025-01-01'),
  ('a1a1a1a1-0000-4000-8000-000000000102', 'a1a1a1a1-0000-4000-8000-000000000001', 'new', 'day', 'permanent', '2025-01-01'),
  ('a1a1a1a1-0000-4000-8000-000000000103', 'a1a1a1a1-0000-4000-8000-000000000001', 'new', 'day', 'permanent', '2025-01-01'),
  ('a1a1a1a1-0000-4000-8000-000000000104', 'a1a1a1a1-0000-4000-8000-000000000001', 'new', 'day', 'permanent', '2025-01-01'),
  ('a1a1a1a1-0000-4000-8000-000000000105', 'a1a1a1a1-0000-4000-8000-000000000001', 'new', 'day', 'permanent', '2025-01-01');

-- ---- schema shape ------------------------------------------------------------------------------------------------------
select is((select confdeltype::text from pg_constraint
            where conrelid = 'public.idof_entries'::regclass and contype = 'f' and confrelid = 'public.profiles'::regclass
              and conkey = array[(select attnum from pg_attribute where attrelid = 'public.idof_entries'::regclass and attname = 'accounting_informed_by')]),
          'n', '#1 accounting_informed_by is an FK to profiles(id) ON DELETE SET NULL');
select is((select prosecdef from pg_proc where oid = 'public.idof_entries_stamp_informed_by()'::regprocedure),
          false, '#2 the stamping trigger function is SECURITY INVOKER');
select is((select count(*)::int from pg_trigger where tgrelid = 'public.idof_entries'::regclass and tgname = 'idof_entries_stamp_informed_by_trg' and not tgisinternal),
          1, '#3 the stamping trigger exists on idof_entries');

-- ===== as admin A ========================================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

-- INSERT with a date + a spoofed actor: the actor is overwritten with the caller.
select lives_ok($$ insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date, accounting_informed_at, accounting_informed_by)
  values ('a1a1a1a1-0000-4000-8000-000000000201', 'a1a1a1a1-0000-4000-8000-000000000001', 'new', 'day', 'permanent', '2025-01-01',
          '2026-11-01', 'a1a1a1a1-0000-4000-8000-0000000000a2') $$, '#4 admin A inserts a line with a date and a spoofed actor');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000201'),
          'a1a1a1a1-0000-4000-8000-0000000000a1'::uuid, '#5 the spoofed actor on INSERT was overwritten with the caller (A)');
-- INSERT without a date + a spoofed actor: NULL.
select lives_ok($$ insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date, accounting_informed_by)
  values ('a1a1a1a1-0000-4000-8000-000000000202', 'a1a1a1a1-0000-4000-8000-000000000001', 'new', 'day', 'permanent', '2025-01-01',
          'a1a1a1a1-0000-4000-8000-0000000000a2') $$, '#6 admin A inserts a line with no date and a spoofed actor');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000202'),
          null::uuid, '#7 no date on INSERT => no actor, spoof discarded');

-- UPDATE: set the date on a blank row => stamped.
select results_eq($$ with u as (update public.idof_entries set accounting_informed_at = '2026-11-01'
                                 where id = 'a1a1a1a1-0000-4000-8000-000000000102' returning 1) select count(*)::int from u $$,
                  $$ values (1) $$, '#8 admin A sets the informed date on a blank row');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000102'),
          'a1a1a1a1-0000-4000-8000-0000000000a1'::uuid, '#9 setting the date stamped A');
-- A spoofed actor in the same UPDATE as the date is overwritten.
select lives_ok($$ update public.idof_entries set accounting_informed_at = '2026-11-02', accounting_informed_by = 'a1a1a1a1-0000-4000-8000-0000000000b1'
                    where id = 'a1a1a1a1-0000-4000-8000-000000000101' $$, '#10 admin A sets a date together with a spoofed actor');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000101'),
          'a1a1a1a1-0000-4000-8000-0000000000a1'::uuid, '#11 the spoofed actor in the same UPDATE was overwritten with A');

-- ===== as admin B ========================================================================================================
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a2","role":"authenticated"}', true);

-- Date unchanged (re-saved with the same value, the form's behaviour): the stored actor (A) is kept.
select lives_ok($$ update public.idof_entries set accounting_informed_at = '2026-11-01' where id = 'a1a1a1a1-0000-4000-8000-000000000102' $$,
                '#12 admin B re-saves the same date');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000102'),
          'a1a1a1a1-0000-4000-8000-0000000000a1'::uuid, '#13 an unchanged date keeps the original actor (A), not B');
-- PATCHing ONLY the actor column cannot reassign or clear it.
select lives_ok($$ update public.idof_entries set accounting_informed_by = 'a1a1a1a1-0000-4000-8000-0000000000a2' where id = 'a1a1a1a1-0000-4000-8000-000000000102' $$,
                '#14 admin B PATCHes only accounting_informed_by to B');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000102'),
          'a1a1a1a1-0000-4000-8000-0000000000a1'::uuid, '#15 a direct write of the actor column is reverted to the stored actor');
select lives_ok($$ update public.idof_entries set accounting_informed_by = null where id = 'a1a1a1a1-0000-4000-8000-000000000102' $$,
                '#16 admin B PATCHes accounting_informed_by to null');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000102'),
          'a1a1a1a1-0000-4000-8000-0000000000a1'::uuid, '#17 nulling the actor column directly does not erase the stamp');
-- An update that does not touch either column leaves the actor alone (trigger does not even fire).
select lives_ok($$ update public.idof_entries set remarks = 'edited by B' where id = 'a1a1a1a1-0000-4000-8000-000000000102' $$,
                '#18 admin B edits an unrelated column');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000102'),
          'a1a1a1a1-0000-4000-8000-0000000000a1'::uuid, '#19 an unrelated edit keeps the actor');
-- Date CHANGED to a different non-null value: restamped to the editor.
select lives_ok($$ update public.idof_entries set accounting_informed_at = '2026-11-03' where id = 'a1a1a1a1-0000-4000-8000-000000000102' $$,
                '#20 admin B changes the date');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000102'),
          'a1a1a1a1-0000-4000-8000-0000000000a2'::uuid, '#21 a changed date is restamped to the editor (B)');
-- Cleared date (even with a spoofed actor in the same UPDATE) => NULL.
select lives_ok($$ update public.idof_entries set accounting_informed_at = null, accounting_informed_by = 'a1a1a1a1-0000-4000-8000-0000000000a2'
                    where id = 'a1a1a1a1-0000-4000-8000-000000000102' $$, '#22 admin B clears the date (with a spoofed actor)');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000102'),
          null::uuid, '#23 clearing the date clears the actor');

-- ===== as a non-admin (SA): RLS still decides who may write idof_entries ===================================================
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select results_eq($$ with u as (update public.idof_entries set accounting_informed_at = '2026-11-04'
                                 where id = 'a1a1a1a1-0000-4000-8000-000000000103' returning 1) select count(*)::int from u $$,
                  $$ values (0) $$, '#24 a non-admin update touches 0 rows (RLS)');
select throws_ok($$ insert into public.idof_entries (detachment_id, request_type, shift, accounting_informed_at)
                     values ('a1a1a1a1-0000-4000-8000-000000000001', 'new', 'day', '2026-11-04') $$,
                 '42501', null, '#25 a non-admin insert is refused (RLS)');

-- ===== as service_role: no user => NULL ====================================================================================
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$ update public.idof_entries set accounting_informed_at = '2026-11-05' where id = 'a1a1a1a1-0000-4000-8000-000000000103' $$,
                '#26 service_role sets a date (the notice auto-stamp / import shape)');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000103'),
          null::uuid, '#27 a service_role stamp has no actor (NULL)');
-- A `sub` claim next to a service_role JWT role is not a user.
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"service_role"}', true);
select lives_ok($$ update public.idof_entries set accounting_informed_at = '2026-11-06', accounting_informed_by = 'a1a1a1a1-0000-4000-8000-0000000000a2'
                    where id = 'a1a1a1a1-0000-4000-8000-000000000103' $$, '#28 service_role changes the date with a sub claim and a spoofed actor');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000103'),
          null::uuid, '#29 still NULL: only an authenticated JWT identifies a user');
-- A service_role write that leaves the date unchanged keeps whatever was there (the row 201 stamp from admin A).
select lives_ok($$ update public.idof_entries set accounting_informed_at = '2026-11-01' where id = 'a1a1a1a1-0000-4000-8000-000000000201' $$,
                '#30 service_role re-saves an unchanged date on an A-stamped row');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000201'),
          'a1a1a1a1-0000-4000-8000-0000000000a1'::uuid, '#31 an unchanged date keeps A even through a service_role write');

-- ===== as the privileged connection with no JWT (migrations / postgres) =====================================================
reset role;
select set_config('request.jwt.claims', '', true);
select lives_ok($$ update public.idof_entries set accounting_informed_at = '2026-11-07' where id = 'a1a1a1a1-0000-4000-8000-000000000201' $$,
                '#32 a no-JWT write changes the date');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000201'),
          null::uuid, '#33 a no-JWT stamp has no actor (NULL)');
-- Existing-row semantics: a row that was never stamped stays NULL (no backfill).
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000202'),
          null::uuid, '#34 a row without a date has no actor');

-- ===== deleting the stamped user's profile: the FK's ON DELETE SET NULL must clear the actor, keep the date ====================
-- Admins C and D stamp rows 104 / 105; the delete runs the way the app does it (auth.users -> cascade to profiles) for C, and
-- as a direct profiles delete for D. The referential UPDATE fires the trigger with an unchanged date, which used to restore the
-- deleted uuid (a dangling reference, or a failing delete).
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select lives_ok($$ update public.idof_entries set accounting_informed_at = '2026-11-08' where id = 'a1a1a1a1-0000-4000-8000-000000000104' $$,
                '#35 admin C stamps row 104');
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a4","role":"authenticated"}', true);
select lives_ok($$ update public.idof_entries set accounting_informed_at = '2026-11-09' where id = 'a1a1a1a1-0000-4000-8000-000000000105' $$,
                '#36 admin D stamps row 105');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000104'),
          'a1a1a1a1-0000-4000-8000-0000000000a3'::uuid, '#37 row 104 carries C');

reset role;
select set_config('request.jwt.claims', '', true);
select lives_ok($$ delete from auth.users where id = 'a1a1a1a1-0000-4000-8000-0000000000a3' $$,
                '#38 deleting C''s auth user (cascading to the profile) succeeds');
select is((select count(*)::int from public.profiles where id = 'a1a1a1a1-0000-4000-8000-0000000000a3'), 0,
          '#39 C''s profile is gone');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000104'),
          null::uuid, '#40 row 104 actor was cleared by the FK action (no dangling uuid)');
select is((select accounting_informed_at from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000104'),
          '2026-11-08'::date, '#41 row 104 keeps its informed date');
select lives_ok($$ delete from public.profiles where id = 'a1a1a1a1-0000-4000-8000-0000000000a4' $$,
                '#42 a direct delete of D''s profile succeeds');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000105'),
          null::uuid, '#43 row 105 actor was cleared by the FK action');
select is((select accounting_informed_at from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000105'),
          '2026-11-09'::date, '#44 row 105 keeps its informed date');
select is((select count(*)::int from public.idof_entries e
            where e.accounting_informed_by is not null
              and not exists (select 1 from public.profiles p where p.id = e.accounting_informed_by)),
          0, '#45 no idof_entries row references a missing profile');

-- The spoof protection is unchanged: while the stamped profile still exists, an admin nulling the column is restored.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok($$ update public.idof_entries set accounting_informed_at = '2026-11-10' where id = 'a1a1a1a1-0000-4000-8000-000000000201' $$,
                '#46 admin A restamps row 201');
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select lives_ok($$ update public.idof_entries set accounting_informed_by = null where id = 'a1a1a1a1-0000-4000-8000-000000000201' $$,
                '#47 admin B PATCHes accounting_informed_by to null on a row stamped by a live profile (A)');
select is((select accounting_informed_by from public.idof_entries where id = 'a1a1a1a1-0000-4000-8000-000000000201'),
          'a1a1a1a1-0000-4000-8000-0000000000a1'::uuid, '#48 the stamp of a LIVE profile is restored, not cleared');
reset role;

select * from finish();
rollback;
