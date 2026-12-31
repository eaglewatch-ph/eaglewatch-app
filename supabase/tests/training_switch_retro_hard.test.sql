-- Proof for 20270414100000_training_switch_retro_hard.sql, run by `supabase test db`.
--
-- Under test: retro enforcement switches to hard only while the saved mode and grace period, the enforced curricula and
-- the exemptions are still what the restricted guards were counted on.
--   allow: service_role writes. deny: authenticated / anon cannot EXECUTE.
-- Each assertion names the production failure it catches. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

-- only the fixtures below may be enforced or exempt
update public.training_curricula set retro_enforced = false;
delete from public.training_retro_exemptions;

insert into public.training_curricula (id, key, name, retro_enforced, active) values
  ('41400000-0000-4000-8000-000000000001', 'proof_hard_counted', 'Proof hard counted', true, true),
  ('41400000-0000-4000-8000-000000000002', 'proof_hard_later', 'Proof hard later', false, true),
  ('41400000-0000-4000-8000-000000000003', 'proof_hard_retired', 'Proof hard retired', true, false);
insert into public.detachments (id, name, area, city) values
  ('41400000-0000-4000-8000-0000000000d1', 'Proof Hard Site One', 'NCR', 'Pgtap City'),
  ('41400000-0000-4000-8000-0000000000d2', 'Proof Hard Site Two', 'NCR', 'Pgtap City');
insert into public.training_retro_exemptions (id, curriculum_id, detachment_id) values
  ('41400000-0000-4000-8000-0000000000e1', '41400000-0000-4000-8000-000000000001', '41400000-0000-4000-8000-0000000000d1');
insert into public.app_settings (key, value) values
  ('training.retro_enforcement_mode', 'soft'), ('training.retro_grace_days', '21')
on conflict (key) do update set value = excluded.value;

create function pg_temp.mode() returns text language sql stable as $$
  select value from public.app_settings where key = 'training.retro_enforcement_mode' $$;
-- the call the app makes after counting the fixtures above
create function pg_temp.switch(
  p_mode text default 'soft', p_grace int default 21,
  p_curricula uuid[] default array['41400000-0000-4000-8000-000000000001']::uuid[],
  p_exemptions uuid[] default array['41400000-0000-4000-8000-0000000000e1']::uuid[]
) returns boolean language sql as $$
  select public.training_switch_retro_hard(p_mode, p_grace, p_curricula, p_exemptions) $$;

set local role service_role;

-- another admin saved the mode or the grace period after the box was shown: the confirmed count is for other rules
select is(pg_temp.switch(p_mode => 'off'), false, 'a changed mode refuses the switch');
select is(pg_temp.switch(p_grace => 14), false, 'a changed grace period refuses the switch');
select is(pg_temp.mode(), 'soft', 'those refusals leave the mode alone');

-- a training ticked after the count (no box in soft) would restrict guards nobody confirmed
update public.training_curricula set retro_enforced = true where id = '41400000-0000-4000-8000-000000000002';
select is(pg_temp.switch(), false, 'a curriculum enforced after the count refuses the switch');
select is(pg_temp.mode(), 'soft', 'that refusal leaves the mode alone');
update public.training_curricula set retro_enforced = false where id = '41400000-0000-4000-8000-000000000002';

-- the same through a retired curriculum brought back with its tick still on
update public.training_curricula set active = true where id = '41400000-0000-4000-8000-000000000003';
select is(pg_temp.switch(), false, 'an enforced curriculum reactivated after the count refuses the switch');
update public.training_curricula set active = false where id = '41400000-0000-4000-8000-000000000003';

-- an exemption removed after the count: that site's guards were left out of the number
select is(
  pg_temp.switch(p_exemptions => array['41400000-0000-4000-8000-0000000000e1', '41400000-0000-4000-8000-0000000000ef']::uuid[]),
  false, 'an exemption removed after the count refuses the switch');
select is(pg_temp.mode(), 'soft', 'that refusal leaves the mode alone');

-- NULL taken as "nothing to compare" would let every later change through
select throws_ok($$ select public.training_switch_retro_hard('soft', 21, null, '{}') $$, '22023', null, 'a NULL curricula list is refused');
select throws_ok($$ select public.training_switch_retro_hard('soft', 21, '{}', null) $$, '22023', null, 'a NULL exemption list is refused');

-- the app's own write must get through as service_role; the retired curriculum is not counted and must not block it
select is(pg_temp.switch(), true, 'matching values switch to hard, with a retired enforced curriculum uncounted');
select is(pg_temp.mode(), 'hard', 'the mode is saved');

-- changes that only loosen must not send the admin round again
update public.app_settings set value = 'soft' where key = 'training.retro_enforcement_mode';
update public.training_curricula set retro_enforced = false where id = '41400000-0000-4000-8000-000000000001';
insert into public.training_retro_exemptions (curriculum_id, detachment_id) values
  ('41400000-0000-4000-8000-000000000001', '41400000-0000-4000-8000-0000000000d2');
select is(pg_temp.switch(), true, 'a curriculum no longer enforced and a new exemption do not refuse');

-- a missing row cannot be locked, so a first save of the mode could land between the check and the write
delete from public.app_settings where key = 'training.retro_enforcement_mode';
select is(pg_temp.switch(), true, 'a missing mode row reads as soft');
select is(pg_temp.mode(), 'hard', 'the mode row is written');

reset role;
-- a delete landing between the seeding insert and the lock leaves one row unlocked, so a save of the grace period would
-- not wait. The trigger stands in for that delete: it drops the seeding of the grace row.
update public.app_settings set value = 'soft' where key = 'training.retro_enforcement_mode';
delete from public.app_settings where key = 'training.retro_grace_days';
create function pg_temp.skip_grace() returns trigger language plpgsql as $$
begin
  if new.key = 'training.retro_grace_days' then return null; end if;
  return new;
end $$;
create trigger proof_skip_grace before insert on public.app_settings for each row execute function pg_temp.skip_grace();
set local role service_role;
select is(pg_temp.switch(p_grace => 14), false, 'a setting that cannot be locked refuses the switch');
select is(pg_temp.mode(), 'soft', 'that refusal leaves the mode alone');
reset role;
drop trigger proof_skip_grace on public.app_settings;

-- a session role reaching it would lock guards out without the action's admin check and confirm box
set local role authenticated;
select throws_ok($$ select public.training_switch_retro_hard('soft', 14, '{}', '{}') $$, '42501', null, 'authenticated cannot execute it');
reset role;
set local role anon;
select throws_ok($$ select public.training_switch_retro_hard('soft', 14, '{}', '{}') $$, '42501', null, 'anon cannot execute it');
reset role;

select * from finish();
rollback;
