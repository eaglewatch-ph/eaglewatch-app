-- Proof for 20270411110000_training_retro_lock_write.sql, run by `supabase test db`.
--
-- Under test: a new grace period or an enforced curriculum is written only while the saved retro mode and grace period
-- are still the ones the app decided on.
--   allow: service_role writes. deny: authenticated / anon cannot EXECUTE.
-- Each assertion names the production failure it catches. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

insert into public.training_curricula (id, key, name) values
  ('32900000-0000-4000-8000-000000000001', 'proof_retro_lock', 'Proof retro lock');
insert into public.app_settings (key, value) values
  ('training.retro_enforcement_mode', 'hard'), ('training.retro_grace_days', '21')
on conflict (key) do update set value = excluded.value;

create function pg_temp.grace() returns text language sql stable as $$
  select value from public.app_settings where key = 'training.retro_grace_days' $$;
create function pg_temp.enforced() returns boolean language sql stable as $$
  select retro_enforced from public.training_curricula where id = '32900000-0000-4000-8000-000000000001' $$;

set local role service_role;

-- a stale decision written anyway restricts guards without the confirm box
select is(public.training_write_retro_lock('soft', 21, 10, null), false, 'a changed mode refuses the grace period');
select is(public.training_write_retro_lock('hard', 7, 10, null), false, 'a changed grace period refuses the grace period');
select is(public.training_write_retro_lock('soft', 21, null, '32900000-0000-4000-8000-000000000001'), false, 'a changed mode refuses the curriculum');
select is(public.training_write_retro_lock('hard', 7, null, '32900000-0000-4000-8000-000000000001'), false, 'a changed grace period refuses the curriculum');
select is(pg_temp.grace(), '21', 'a refusal leaves the grace period alone');
select is(pg_temp.enforced(), false, 'a refusal leaves the curriculum alone');

-- the app's own writes must get through as service_role
select is(public.training_write_retro_lock('hard', 21, null, '32900000-0000-4000-8000-000000000001'), true, 'matching values enforce the curriculum');
select is(pg_temp.enforced(), true, 'the curriculum is enforced');
select is(pg_temp.grace(), '21', 'enforcing leaves the grace period alone');
select is(public.training_write_retro_lock('hard', 21, 10, null), true, 'matching values write the grace period');
select is(pg_temp.grace(), '10', 'the new grace period is saved');

-- a call naming both writes, or neither, or a period the page refuses
select throws_ok($$ select public.training_write_retro_lock('hard', 10, 5, '32900000-0000-4000-8000-000000000001') $$, '22023', null, 'both writes at once are refused');
select throws_ok($$ select public.training_write_retro_lock('hard', 10, null, null) $$, '22023', null, 'neither write is refused');
select throws_ok($$ select public.training_write_retro_lock('hard', 10, 366, null) $$, '22023', null, 'a period over 365 days is refused');

-- a stale page or a forged id: reported as written, it left an audit row for a change that never happened
select throws_ok($$ select public.training_write_retro_lock('hard', 10, null, '32900000-0000-4000-8000-0000000000ff') $$, 'P0002', null, 'a curriculum that does not exist is refused');

-- a missing row cannot be locked, so a first save of the mode could land between the check and the write
delete from public.app_settings where key = 'training.retro_enforcement_mode';
select is(public.training_write_retro_lock('soft', 10, 5, null), true, 'a missing mode row reads as soft');
select is(
  (select string_agg(key || '=' || value, ' ' order by key) from public.app_settings
    where key in ('training.retro_enforcement_mode', 'training.retro_grace_days')),
  'training.retro_enforcement_mode=soft training.retro_grace_days=5',
  'both settings rows exist after the call, so there is a row to lock');

reset role;
-- a delete landing between the seeding insert and the lock leaves one row unlocked, so a save of the mode would not
-- wait. The trigger stands in for that delete: it drops the seeding of the mode row.
delete from public.app_settings where key = 'training.retro_enforcement_mode';
create function pg_temp.skip_mode() returns trigger language plpgsql as $$
begin
  if new.key = 'training.retro_enforcement_mode' then return null; end if;
  return new;
end $$;
create trigger proof_skip_mode before insert on public.app_settings for each row execute function pg_temp.skip_mode();
set local role service_role;
select is(public.training_write_retro_lock('soft', 5, 3, null), false, 'a setting that cannot be locked refuses the write');
select is(pg_temp.grace(), '5', 'that refusal leaves the grace period alone');
reset role;
drop trigger proof_skip_mode on public.app_settings;

-- a session role reaching it would change who is locked out without the action's admin check
set local role authenticated;
select throws_ok($$ select public.training_write_retro_lock('hard', 10, 0, null) $$, '42501', null, 'authenticated cannot execute it');
reset role;
set local role anon;
select throws_ok($$ select public.training_write_retro_lock('hard', 10, 0, null) $$, '42501', null, 'anon cannot execute it');
reset role;

select * from finish();
rollback;
