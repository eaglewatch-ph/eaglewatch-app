-- Proof for 20270329100000_reopen_training_module_group.sql, run by `supabase test db`.
--
-- Under test: reopening a module for a group or one guard is one transaction that retires each completed cycle, opens the
-- next one, resets the scoped lesson progress and re-opens the enrollment. An admin's force retake (p_audit) writes its audit
-- row in the same transaction, and the same operation id runs only once.
--   allow: service_role reopens. deny: authenticated / anon / PUBLIC cannot EXECUTE.
-- Each assertion names the production failure it catches. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('32800000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
-- curriculum 1 · modules 11 full, 12 exam_only with an exam, 13 exam_only without one, 14 draft · lessons = module*10 + 1 video, 2 guide,
-- 3 acknowledgement · detachments 21, 22 · guards 31..34 · admin 41 · operation ids 50..
create function pg_temp.reopen(p_module int, p_employee int default null, p_detachment int default null, p_bump boolean default false, p_source text default 'recert')
returns jsonb language sql as $$
  select public.reopen_training_module(pg_temp.u(p_module), p_source,
    case when p_employee is not null then pg_temp.u(p_employee) end,
    case when p_detachment is not null then pg_temp.u(p_detachment) end, p_bump) $$;
create function pg_temp.answer(p_reopened int, p_replayed boolean default false) returns jsonb language sql immutable as $$
  select jsonb_build_object('reopened', p_reopened, 'replayed', p_replayed) $$;
-- an admin's force retake: the same call with the audit context the app resolves
create function pg_temp.force(p_module int, p_op int, p_detachment int default null, p_bump boolean default false, p_source text default 'recert')
returns jsonb language sql as $$
  select public.reopen_training_module(pg_temp.u(p_module), p_source, null,
    case when p_detachment is not null then pg_temp.u(p_detachment) end, p_bump,
    jsonb_build_object('actor_id', pg_temp.u(41), 'actor_email', 'PGTAP-Reopen-Admin@pgtap.invalid', 'actor_role', 'admin',
      'ip', '203.0.113.7', 'user_agent', 'pgTAP', 'operation_id', pg_temp.u(p_op))) $$;
create function pg_temp.audits(p_module int) returns integer language sql as $$
  select count(*)::int from public.audit_log where action = 'training.module.force_retake' and resource_id = pg_temp.u(p_module)::text $$;
-- every cycle of a guard+module: number, live or retired, finished or open
create function pg_temp.cycles(p_employee int, p_module int) returns text language sql as $$
  select string_agg(cycle || case when superseded_at is null then ' live' else ' retired' end || case when completed_at is null then ' open' else ' done' end, ', ' order by cycle)
    from public.training_module_completions where employee_id = pg_temp.u(p_employee) and module_id = pg_temp.u(p_module) $$;
-- the lesson types a guard still has progress on, in one module
create function pg_temp.progress(p_employee int, p_module int) returns text language sql as $$
  select coalesce(string_agg(l.type, ',' order by l.type), '') from public.training_lesson_progress p join public.training_lessons l on l.id = p.lesson_id
   where p.employee_id = pg_temp.u(p_employee) and l.module_id = pg_temp.u(p_module) $$;
create function pg_temp.enrollment(p_employee int) returns text language sql as $$
  select status || case when completed_at is null then ' -' else ' dated' end from public.training_enrollments
   where employee_id = pg_temp.u(p_employee) and curriculum_id = pg_temp.u(1) $$;
create function pg_temp.version(p_module int) returns integer language sql as $$ select version from public.training_modules where id = pg_temp.u(p_module) $$;

insert into auth.users (id, email, aud, role) values (pg_temp.u(41), 'pgtap-reopen-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.training_curricula (id, key, name) values (pg_temp.u(1), 'pgtap-reopen', 'pgTAP reopen curriculum');
insert into public.training_modules (id, curriculum_id, title, status, refresher_scope) values
  (pg_temp.u(11), pg_temp.u(1), 'pgTAP full', 'published', 'full'),
  (pg_temp.u(12), pg_temp.u(1), 'pgTAP exam only', 'published', 'exam_only'),
  (pg_temp.u(13), pg_temp.u(1), 'pgTAP exam only, no exam', 'published', 'exam_only'),
  (pg_temp.u(14), pg_temp.u(1), 'pgTAP draft', 'draft', 'full');
insert into public.training_exams (module_id) values (pg_temp.u(12));
insert into public.training_lessons (id, module_id, type, title)
  select pg_temp.u((m * 10 + k)::int), pg_temp.u(m), t, 'pgTAP lesson' from unnest(array[11, 12, 13]) m, unnest(array['video', 'guide', 'acknowledgement']) with ordinality x(t, k);
insert into public.detachments (id, name, area, city) values (pg_temp.u(21), 'pgTAP reopen site A', 'NCR', 'Pgtap City'), (pg_temp.u(22), 'pgTAP reopen site B', 'NCR', 'Pgtap City');
insert into public.employees (id, employee_type, status, guard_code, detachment_id)
  select pg_temp.u(n), 'guard', 'on_duty', 'PGT-RO-' || n, pg_temp.u(case when n = 34 then 22 else 21 end) from generate_series(31, 34) n;
insert into public.training_enrollments (employee_id, curriculum_id, status, completed_at)
  select pg_temp.u(n), pg_temp.u(1), 'complete', now() from unnest(array[31, 32, 34]) n;
-- module 11: 31 done once, 32 done on its second cycle, 33 not finished, 34 done at the other site
insert into public.training_module_completions (employee_id, module_id, curriculum_id, cycle, source, refresher_scope, completed_at, superseded_at, content_version) values
  (pg_temp.u(31), pg_temp.u(11), pg_temp.u(1), 1, 'initial', 'full', now(), null, 1),
  (pg_temp.u(32), pg_temp.u(11), pg_temp.u(1), 1, 'initial', 'full', now(), now(), 1),
  (pg_temp.u(32), pg_temp.u(11), pg_temp.u(1), 2, 'retake', 'full', now(), null, 1),
  (pg_temp.u(33), pg_temp.u(11), pg_temp.u(1), 1, 'initial', 'full', null, null, null),
  (pg_temp.u(34), pg_temp.u(11), pg_temp.u(1), 1, 'initial', 'full', now(), null, 1),
  (pg_temp.u(31), pg_temp.u(12), pg_temp.u(1), 1, 'initial', 'exam_only', now(), null, 1),
  (pg_temp.u(33), pg_temp.u(13), pg_temp.u(1), 1, 'initial', 'exam_only', now(), null, 1);
insert into public.training_lesson_progress (employee_id, lesson_id, status)
  select pg_temp.u(e), l.id, 'completed' from unnest(array[31, 32, 33, 34]) e, public.training_lessons l where l.module_id = pg_temp.u(11)
  union all
  select pg_temp.u(31), l.id, 'completed' from public.training_lessons l where l.module_id = pg_temp.u(12)
  union all
  select pg_temp.u(33), l.id, 'completed' from public.training_lessons l where l.module_id = pg_temp.u(13);

-- ===== a failure part-way leaves everything as it was ===========================================================================
set local role service_role;
-- catches: the old cycle retired (and signatures voided) while the next one is never created. The unknown source fails the insert.
select throws_ok($$ select pg_temp.force(11, 50, p_bump => true, p_source => 'bogus') $$, '23514', null, 'a failing insert of the next cycle fails the call');
reset role;
select is(pg_temp.cycles(31, 11), '1 live done', 'atomic: the old cycle is still live');
select is(pg_temp.version(11), 1, 'atomic: the version is unchanged');
select is(pg_temp.progress(31, 11), 'acknowledgement,guide,video', 'atomic: lesson progress is unchanged');
select is(pg_temp.audits(11), 0, 'atomic: a call that errors writes no audit row');

-- ===== a guard's own retake, of an exam-only refresher with no exam =============================================================
set local role service_role;
select is(pg_temp.reopen(13, p_employee => 33, p_source => 'retake'), pg_temp.answer(1), 'exam only without an exam');
reset role;
-- catches: an exam-only refresher with no exam to redo resetting nothing, so it re-completes at once
select is(pg_temp.progress(33, 13), 'acknowledgement', 'exam only without an exam resets the lessons');
-- catches: an exam finished while the reopen waited for a lock counting for the new cycle, because the cycle was stamped with the
-- transaction's start (now()) instead of the time after the locks
select ok((select n.started_at > now() and o.superseded_at = n.started_at
             from public.training_module_completions n
             join public.training_module_completions o on o.employee_id = n.employee_id and o.module_id = n.module_id and o.cycle = n.cycle - 1
            where n.employee_id = pg_temp.u(33) and n.module_id = pg_temp.u(13) and n.superseded_at is null),
  'the old cycle is retired and the new one starts after the locks, at one instant');
select is(pg_temp.audits(13), 0, 'a guard''s own retake writes no audit row');

-- ===== allow: one detachment, with a version bump ===============================================================================
set local role service_role;
select is(pg_temp.force(11, 51, p_detachment => 21, p_bump => true), pg_temp.answer(2), 'allow: service_role reopens the two finished guards of the detachment');
reset role;
-- catches: a mass reset of certifications with no record of who did it or how many it reached
select is((select jsonb_agg(jsonb_build_object('actor', actor_id, 'email', actor_email, 'role', actor_role, 'type', resource_type,
              'ip', ip, 'agent', user_agent, 'meta', metadata))
             from public.audit_log where action = 'training.module.force_retake' and resource_id = pg_temp.u(11)::text),
  jsonb_build_array(jsonb_build_object('actor', pg_temp.u(41), 'email', 'pgtap-reopen-admin@pgtap.invalid', 'role', 'admin', 'type', 'training_modules',
    'ip', '203.0.113.7', 'agent', 'pgTAP',
    'meta', jsonb_build_object('content_update', true, 'detachment_id', pg_temp.u(21), 'reopened', 2, 'operation_id', pg_temp.u(51)))),
  'one audit row, with the actor, the options and the real count');
-- catches: no live cycle, two live cycles, or a cycle number that collides with an old one
select is(pg_temp.cycles(31, 11), '1 retired done, 2 live open', 'first guard: exactly one live, open next cycle');
select is(pg_temp.cycles(32, 11), '1 retired done, 2 retired done, 3 live open', 'second guard: numbered after the highest cycle');
select is((select count(*)::int from public.training_module_completions where module_id = pg_temp.u(11) and superseded_at is null and source = 'recert'
             and refresher_scope = 'full' and curriculum_id = pg_temp.u(1) and content_version is null and started_at > now()), 2, 'the new cycles carry source, scope, curriculum and start');
-- catches: reopening guards who have nothing to reopen, or who belong to another detachment
select is(pg_temp.cycles(33, 11), '1 live open', 'an unfinished guard is untouched');
select is(pg_temp.cycles(34, 11), '1 live done', 'a guard of another detachment is untouched');
select is(pg_temp.progress(33, 11) || ' / ' || pg_temp.progress(34, 11), 'acknowledgement,guide,video / acknowledgement,guide,video', 'their progress is untouched');
-- catches: signed acknowledgements wiped, or lessons left done so the module completes again at once
select is(pg_temp.progress(31, 11), 'acknowledgement', 'first guard: only the acknowledgement progress is kept');
select is(pg_temp.progress(32, 11), 'acknowledgement', 'second guard: only the acknowledgement progress is kept');
select is(pg_temp.progress(31, 12), 'acknowledgement,guide,video', 'progress in another module is untouched');
-- catches: a reopened module still showing as a complete curriculum
select is(pg_temp.enrollment(31), 'in_progress -', 'enrollment is back to in_progress');
select is(pg_temp.enrollment(34), 'complete dated', 'the other detachment keeps its complete enrollment');
select is(pg_temp.version(11), 2, 'the version is bumped');

-- ===== nobody to reopen, one guard, and the exam-only case with an exam =========================================================
set local role service_role;
-- catches: a content update that does not void signatures because nobody is certified at this moment
select is(pg_temp.reopen(11, p_employee => 33, p_bump => true), pg_temp.answer(0), 'an unfinished module reopens nobody');
select is(pg_temp.version(11), 3, 'the version is bumped even when nobody is targeted');
-- catches: a force retake that reaches nobody (it can still void signatures) leaving no record
select is(pg_temp.force(11, 52, p_detachment => 21), pg_temp.answer(0), 'a force retake can reach nobody');
reset role;
select is((select metadata ->> 'reopened' from public.audit_log where metadata ->> 'operation_id' = pg_temp.u(52)::text), '0', 'and is still audited');
set local role service_role;
-- catches: a guard's own retake reopening the whole cohort
select is(pg_temp.reopen(11, p_employee => 34, p_source => 'retake'), pg_temp.answer(1), 'one guard can be reopened');
select is(pg_temp.cycles(34, 11) || ' / ' || pg_temp.cycles(31, 11), '1 retired done, 2 live open / 1 retired done, 2 live open', 'only that guard moved on');
select is(pg_temp.version(11), 3, 'no version bump unless asked');
-- catches: an exam-only refresher wiping lessons
select is(pg_temp.reopen(12), pg_temp.answer(1), 'exam only with an exam');
select is(pg_temp.progress(31, 12), 'acknowledgement,guide,video', 'exam only with an exam keeps lesson progress');
-- catches: a draft or unknown module being reopened or version-bumped
select is(pg_temp.reopen(14, p_bump => true), null::jsonb, 'a module that is not published answers NULL');
select is(pg_temp.version(14), 1, 'and is not bumped');
select is(pg_temp.reopen(99), null::jsonb, 'an unknown module answers NULL');

-- ===== the same operation sent again ============================================================================================
reset role;
update public.training_module_completions set completed_at = now() where employee_id = pg_temp.u(31) and module_id = pg_temp.u(11) and superseded_at is null;
set local role service_role;
-- catches: a retry after a lost reply bumping the version again (voiding signatures collected since) or reopening a guard who
-- has finished again in the meantime
select is(pg_temp.force(11, 51, p_detachment => 21, p_bump => true), pg_temp.answer(2, true), 'the same operation id answers the recorded count, marked as a replay');
reset role;
select is(pg_temp.cycles(31, 11), '1 retired done, 2 live done', 'and reopens nobody again');
select is(pg_temp.version(11), 3, 'and does not bump the version again');
select is(pg_temp.audits(11), 2, 'and writes no second audit row');
set local role service_role;
-- catches: the replay check swallowing a later, separate force retake
select is(pg_temp.force(11, 53, p_detachment => 21), pg_temp.answer(1), 'a different operation id runs');
reset role;
select is(pg_temp.cycles(31, 11), '1 retired done, 2 retired done, 3 live open', 'and reopens the guard who finished again');

-- ===== deny =====================================================================================================================
select ok(has_function_privilege('service_role', 'public.reopen_training_module(uuid,text,uuid,uuid,boolean,jsonb)', 'EXECUTE'), 'allow: service_role may execute');
-- catches: any signed-in or anonymous caller wiping certifications through the API
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.reopen_training_module(uuid,text,uuid,uuid,boolean,jsonb)'::regprocedure and a.grantee = 0),
  'deny: PUBLIC holds no EXECUTE');
set local role authenticated;
select throws_ok($$ select public.reopen_training_module('32800000-0000-4000-8000-000000000011', 'recert') $$, '42501', null, 'deny: authenticated is refused');
set local role anon;
select throws_ok($$ select public.reopen_training_module('32800000-0000-4000-8000-000000000011', 'recert') $$, '42501', null, 'deny: anon is refused');
reset role;

select * from finish();
rollback;
