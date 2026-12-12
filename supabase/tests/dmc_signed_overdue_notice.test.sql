-- Proof for public.dmc_insert_signed_overdue_notice (migration 20270124110000_dmc_signed_overdue_registry.sql, #3242). Run by `supabase test db`.
-- Failures this catches in production:
--   * the overdue reminder sent to a login whose DMC write scope no longer holds the store (reassigned store: the check and the insert are one statement);
--   * the kind being caller-controlled (the function must always write 'dmc.signed_overdue_sa');
--   * anon / authenticated being able to write a notification for anyone through the function;
--   * (#3276) a grant regression on the function itself passing unseen: the body's service-role-only helper also raises 42501, so the two
--     calls below stay green when EXECUTE is granted back to anon / authenticated; the grants are asserted directly.
-- Everything rolls back; synthetic fixtures only.
begin;
create extension if not exists pgtap with schema extensions;
select plan(8);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('28500000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('28500000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.n() returns int language sql stable as $$ select count(*)::int from public.notifications where recipient_id = pg_temp.u(1) $$;
grant execute on function pg_temp.u(int), pg_temp.d(int), pg_temp.n() to public;

insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-dson-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 1) n;
update public.profiles set roles = array['sa'], status = 'active' where id = pg_temp.u(1);
insert into public.clients (id, name) values ('28500000-0000-4000-8000-0000000c0001', 'pgTAP DSON C1');
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day, active)
values ('28500000-0000-4000-8000-0000000ba001', 9202, 1, 15, 16, 20, true);
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id, store_group) values
  (pg_temp.d(1), 'pgTAP DSON S1', 'NCR', 'Pgtap City', '28500000-0000-4000-8000-0000000c0001', '2024-01-01', '28500000-0000-4000-8000-0000000ba001', 7),
  (pg_temp.d(2), 'pgTAP DSON S2', 'NCR', 'Pgtap City', '28500000-0000-4000-8000-0000000c0001', '2024-01-01', '28500000-0000-4000-8000-0000000ba001', 7);
insert into public.employees (id, employee_type, status, user_id, linked_user_ids) values ('28500000-0000-4000-8000-0000000b0001', 'sa', 'on_duty', pg_temp.u(1), '{}');
set local session_replication_role = replica;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(1), '28500000-0000-4000-8000-0000000b0001', 'Security Assistant');
set local session_replication_role = origin;

-- ALLOW: service_role, store in the login's write scope -> one row, kind fixed by the function
set local role service_role;
select is(public.dmc_insert_signed_overdue_notice(pg_temp.u(1), pg_temp.d(1), '{"detachment_id":"x","period_code":"P1"}'::jsonb), true, 'in scope: a row is inserted');
select is((select kind from public.notifications where recipient_id = pg_temp.u(1)), 'dmc.signed_overdue_sa', 'the kind is fixed inside the function');
-- DENY: store not in the login's write scope -> false, no extra row
select is(public.dmc_insert_signed_overdue_notice(pg_temp.u(1), pg_temp.d(2), '{"period_code":"P1"}'::jsonb), false, 'out of scope: nothing inserted, false returned');
select is(pg_temp.n(), 1, 'the out-of-scope call left no row');
reset role;

-- DENY: session roles cannot execute it
set local role authenticated;
select throws_ok($$select public.dmc_insert_signed_overdue_notice('28500000-0000-4000-8000-0000000a0001'::uuid, '28500000-0000-4000-8000-0000000d0001'::uuid, '{}'::jsonb)$$, '42501', null, 'authenticated cannot execute it');
reset role;
set local role anon;
select throws_ok($$select public.dmc_insert_signed_overdue_notice('28500000-0000-4000-8000-0000000a0001'::uuid, '28500000-0000-4000-8000-0000000d0001'::uuid, '{}'::jsonb)$$, '42501', null, 'anon cannot execute it');
reset role;
select is(has_function_privilege('authenticated', 'public.dmc_insert_signed_overdue_notice(uuid, uuid, jsonb)', 'EXECUTE'), false, 'authenticated holds no EXECUTE grant on it');
select is(has_function_privilege('anon', 'public.dmc_insert_signed_overdue_notice(uuid, uuid, jsonb)', 'EXECUTE'), false, 'anon holds no EXECUTE grant on it');

select * from finish();
rollback;
