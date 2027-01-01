-- Proof for 20270414100000_training_switch_retro_hard.sql, run by `supabase test db`.
--
-- Under test: retro enforcement switches to hard only while the saved mode and grace period, the enforced curricula, the
-- exemptions and the refresher intervals are still what the restricted guards were counted on.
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
-- a1 is the one the gate looks at; a2 and a3 are still drafts, a3 in a curriculum that is not enforced
insert into public.training_modules (id, curriculum_id, title, status, refresher_interval_value, refresher_interval_unit) values
  ('41400000-0000-4000-8000-0000000000a1', '41400000-0000-4000-8000-000000000001', 'Proof counted module', 'published', 90, 'days'),
  ('41400000-0000-4000-8000-0000000000a2', '41400000-0000-4000-8000-000000000001', 'Proof draft module', 'draft', 30, 'days'),
  ('41400000-0000-4000-8000-0000000000a3', '41400000-0000-4000-8000-000000000002', 'Proof other module', 'draft', 90, 'days');

create function pg_temp.mode() returns text language sql stable as $$
  select value from public.app_settings where key = 'training.retro_enforcement_mode' $$;
-- the call the app makes after counting the fixtures above
create function pg_temp.switch(
  p_mode text default 'soft', p_grace int default 21,
  p_curricula uuid[] default array['41400000-0000-4000-8000-000000000001']::uuid[],
  p_exemptions uuid[] default array['41400000-0000-4000-8000-0000000000e1']::uuid[],
  p_modules jsonb default '[{"id": "41400000-0000-4000-8000-0000000000a1", "curriculum_id": "41400000-0000-4000-8000-000000000001", "value": 90, "unit": "days"}]'
) returns boolean language sql as $$
  select public.training_switch_retro_hard(p_mode, p_grace, p_curricula, p_exemptions, p_modules) $$;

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

-- a refresher interval shortened after the count makes guards overdue that were not counted
update public.training_modules set refresher_interval_value = 30 where id = '41400000-0000-4000-8000-0000000000a1';
select is(pg_temp.switch(), false, 'an interval shortened after the count refuses the switch');
select is(pg_temp.mode(), 'soft', 'that refusal leaves the mode alone');
update public.training_modules set refresher_interval_value = 90 where id = '41400000-0000-4000-8000-0000000000a1';

-- a module published after the count brings its completions under the gate
update public.training_modules set status = 'published' where id = '41400000-0000-4000-8000-0000000000a2';
select is(pg_temp.switch(), false, 'a required module with an interval published after the count refuses the switch');
update public.training_modules set status = 'draft' where id = '41400000-0000-4000-8000-0000000000a2';

-- a counted module moved into an enforced curriculum after the count was left out of the number: its guards were not counted
update public.training_modules set status = 'published', curriculum_id = '41400000-0000-4000-8000-000000000001'
 where id = '41400000-0000-4000-8000-0000000000a3';
select is(
  pg_temp.switch(p_modules => '[{"id": "41400000-0000-4000-8000-0000000000a1", "curriculum_id": "41400000-0000-4000-8000-000000000001", "value": 90, "unit": "days"},
    {"id": "41400000-0000-4000-8000-0000000000a3", "curriculum_id": "41400000-0000-4000-8000-000000000002", "value": 90, "unit": "days"}]'),
  false, 'a module moved into an enforced curriculum after the count refuses the switch');
update public.training_modules set status = 'draft', curriculum_id = '41400000-0000-4000-8000-000000000002'
 where id = '41400000-0000-4000-8000-0000000000a3';

-- NULL taken as "nothing to compare" would let every later change through
select throws_ok($$ select public.training_switch_retro_hard('soft', 21, null, '{}', '[]') $$, '22023', null, 'a NULL curricula list is refused');
select throws_ok($$ select public.training_switch_retro_hard('soft', 21, '{}', null, '[]') $$, '22023', null, 'a NULL exemption list is refused');
select throws_ok($$ select public.training_switch_retro_hard('soft', 21, '{}', '{}', null) $$, '22023', null, 'a NULL module list is refused');

-- the admin would be sent round again for changes that restrict nobody: no interval left, or a training nobody enforces
update public.training_modules set refresher_interval_value = null, refresher_interval_unit = null where id = '41400000-0000-4000-8000-0000000000a1';
update public.training_modules set status = 'published', refresher_interval_value = 30 where id = '41400000-0000-4000-8000-0000000000a3';
select is(pg_temp.switch(), true, 'a module that lost its interval, and one changed in a curriculum not enforced, do not refuse');
update public.training_modules set refresher_interval_value = 90, refresher_interval_unit = 'days' where id = '41400000-0000-4000-8000-0000000000a1';
update public.app_settings set value = 'soft' where key = 'training.retro_enforcement_mode';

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

-- the app says nothing was changed and writes no audit row, so a refusal must not leave a seeded setting behind
reset role;
delete from public.app_settings where key = 'training.retro_enforcement_mode';
set local role service_role;
select is(pg_temp.switch(p_mode => 'off'), false, 'a refusal with the mode row missing');
select is(pg_temp.mode(), null, 'leaves no mode row behind');
reset role;
insert into public.app_settings (key, value) values ('training.retro_enforcement_mode', 'soft');
delete from public.app_settings where key = 'training.retro_grace_days';
set local role service_role;
select is(pg_temp.switch(), false, 'a refusal with the grace row missing');
select is((select count(*) from public.app_settings where key = 'training.retro_grace_days'), 0::bigint, 'leaves no grace row behind');

reset role;
-- a delete landing between the seeding insert and the lock leaves one row unlocked, so a save of the grace period would
-- not wait. The trigger stands in for that delete: it drops the seeding of the grace row.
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
select throws_ok($$ select public.training_switch_retro_hard('soft', 14, '{}', '{}', '[]') $$, '42501', null, 'authenticated cannot execute it');
reset role;
set local role anon;
select throws_ok($$ select public.training_switch_retro_hard('soft', 14, '{}', '{}', '[]') $$, '42501', null, 'anon cannot execute it');
reset role;

select * from finish();
rollback;
