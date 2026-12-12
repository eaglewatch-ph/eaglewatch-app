-- Proof for the isolation refusal of the cross-form SP visit check (migration 20270102100100, enforce_sp_inspection_store_client, R2-B2).
-- The main file sp_inspection_visit_dates.test.sql is one read committed transaction, so this file opens its own REPEATABLE READ one:
-- SET TRANSACTION ISOLATION LEVEL must come before the first query, hence BEGIN ISOLATION LEVEL on the very first statement.
-- Catches: the guard narrowed to SERIALIZABLE only (or never firing), so a REPEATABLE READ writer reads the other form's rows on a stale
-- snapshot and misses a visit another writer just filed. The refusal is the non-retryable P0001 (a 40001 would be retried by PostgREST
-- without bound). Both tables, an insert, as the privileged connection (the check runs for every role, before any FK / NOT NULL check).
-- Synthetic fixtures only; everything rolls back.
begin isolation level repeatable read;
create extension if not exists pgtap with schema extensions;
select plan(4);

select is(current_setting('transaction_isolation'), 'repeatable read', 'the transaction really is REPEATABLE READ');
select throws_ok($q$ insert into public.sa_inspections_sp (id, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-00000000e001', 'f1500000-0000-4000-8000-00000000e0a1', 'f1500000-0000-4000-8000-00000000e0d1', '2027-01-04', '2027-01-04', '10:00', '10:30') $q$,
    'P0001', 'sp_inspection_isolation: This inspection cannot be saved in a repeatable-read or serializable transaction. Use a normal (read committed) transaction.',
    'a REPEATABLE READ insert on the McDonalds form is refused');
select throws_ok($q$ insert into public.sa_inspections_planet_sports_sp (id, sa_id, store_id, visit_date, end_date, start_time, end_time)
    values ('f1500000-0000-4000-8000-00000000e002', 'f1500000-0000-4000-8000-00000000e0a1', 'f1500000-0000-4000-8000-00000000e0d1', '2027-01-04', '2027-01-04', '10:00', '10:30') $q$,
    'P0001', 'sp_inspection_isolation: This inspection cannot be saved in a repeatable-read or serializable transaction. Use a normal (read committed) transaction.',
    'a REPEATABLE READ insert on the Planet Sports form is refused');
select is((select count(*)::int from public.sa_inspections_sp where id = 'f1500000-0000-4000-8000-00000000e001')
           + (select count(*)::int from public.sa_inspections_planet_sports_sp where id = 'f1500000-0000-4000-8000-00000000e002'), 0, 'nothing was written');

select * from finish();
rollback;
