-- Proof for the isolation guard of public.dmc_claim_upload_discard and of the path branches of dmc_insert_generated_sheet / dmc_regenerate /
-- dmc_refresh_beyond_supplement (migration 20270213100000, R1-B2). Its OWN file because the isolation level can only be set before the first query of a transaction; the
-- READ COMMITTED paths are proved by dmc_upload_discard_claim.test.sql. Synthetic fixtures only; everything rolls back.
--
-- Failure this catches in production: an advisory lock orders two transactions but does not refresh a REPEATABLE READ snapshot, so a claim (or a save) running at that level
-- could take the lock after the other side committed and still read a snapshot from before it: the claim answers true for a path a committed sheet references and the cleanup
-- deletes that sheet's PDF. Each function must refuse any level but read committed before it reads. The 'void' action carries no path and must stay open.
begin isolation level repeatable read;
create extension if not exists pgtap with schema extensions;
select plan(6);

create function pg_temp.errc(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate || ':' || left(sqlerrm, 20); end $$;
grant execute on function pg_temp.errc(text) to public;

insert into auth.users (id, email, aud, role) values ('28600000-0000-4000-8000-0000000a0001', 'pgtap-ducx-1@pgtap.invalid', 'authenticated', 'authenticated');
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['manhour'] where id = '28600000-0000-4000-8000-0000000a0001';

select is(current_setting('transaction_isolation'), 'repeatable read', 'setup: this file runs under REPEATABLE READ');

set local role service_role;
select is(pg_temp.errc($q$select public.dmc_claim_upload_discard('28600000-0000-4000-8000-0000000d0001/DUCX/payroll/unsigned-1.pdf')$q$), 'P0001:dmc_upload_isolation',
          'the claim is refused under REPEATABLE READ');
reset role;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"28600000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is(pg_temp.errc($q$select * from public.dmc_insert_generated_sheet('28600000-0000-4000-8000-0000000d0001', '28600000-0000-4000-8000-0000000c0001', 'DUCX', 'payroll', '2026-11-01', '2026-11-15', '28600000-0000-4000-8000-0000000ba001', '28600000-0000-4000-8000-0000000d0001/DUCX/payroll/unsigned-1.pdf', 'P', 'R', 'G', '{}'::jsonb)$q$),
          'P0001:dmc_upload_isolation', 'dmc_insert_generated_sheet is refused under REPEATABLE READ when it carries a path');
select is(pg_temp.errc($q$select public.dmc_regenerate('28600000-0000-4000-8000-0000000d0001', 'DUCX', 'payroll', '2026-11-01', '2026-11-15', '28600000-0000-4000-8000-0000000c0001', 'r', '28600000-0000-4000-8000-0000000a0001', '28600000-0000-4000-8000-0000000d0001/DUCX/payroll/unsigned-1.pdf')$q$),
          'P0001:dmc_upload_isolation', 'dmc_regenerate is refused under REPEATABLE READ when it carries a path');
select is(pg_temp.errc($q$select public.dmc_refresh_beyond_supplement('28600000-0000-4000-8000-0000000d0002', null, 'create', '28600000-0000-4000-8000-0000000d0001/DUCX/beyond_12h/unsigned-1-28600000-0000-4000-8000-0000000e0001.pdf', 'r', '28600000-0000-4000-8000-0000000a0001', 'P', 'R', 'G')$q$),
          'P0001:dmc_upload_isolation', 'dmc_refresh_beyond_supplement create is refused under REPEATABLE READ');
-- the void action has no path: the guard must not gate it (it gets as far as the stale check on a sheet that does not exist)
select is(pg_temp.errc($q$select public.dmc_refresh_beyond_supplement('28600000-0000-4000-8000-0000000d0002', '28600000-0000-4000-8000-0000000d0003', 'void', null, 'r', '28600000-0000-4000-8000-0000000a0001', 'P', 'R', 'G')$q$),
          'EWD01:stale', 'dmc_refresh_beyond_supplement void (no path) is not gated by the isolation guard');
reset role;

select * from finish();
rollback;
