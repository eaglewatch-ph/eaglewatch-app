-- Proof for 20270215110000_training_import_exam.sql, run by `supabase test db`.
--
-- Under test: the exam import is one transaction that upserts the settings, retires the old active questions (never
-- deletes them) and inserts the new ones.
--   allow: service_role import swaps the bank; the old rows stay (inactive, same ids); the settings are saved.
--   deny:  authenticated / anon / PUBLIC cannot EXECUTE.
--   a failing import (empty question list, then a question the table rejects) leaves the settings and the old bank unchanged.
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

insert into public.training_curricula (id, key, name) values ('a0a0a0a0-0000-4000-8000-0000000000e1', 'pgtap-import-exam', 'pgTAP import curriculum');
insert into public.training_modules (id, curriculum_id, title, status) values ('a1a1a1a1-0000-4000-8000-0000000000e1', 'a0a0a0a0-0000-4000-8000-0000000000e1', 'pgTAP import module', 'draft');
insert into public.training_exams (id, module_id, pass_pct, draw_count) values ('a2a2a2a2-0000-4000-8000-0000000000e1', 'a1a1a1a1-0000-4000-8000-0000000000e1', 70, 2);
insert into public.training_exam_questions (id, exam_id, position, stem, options, correct_key) values
  ('a3a3a3a3-0000-4000-8000-0000000000e1', 'a2a2a2a2-0000-4000-8000-0000000000e1', 0, 'old one', '[{"key":"A","text":"a"}]', 'A'),
  ('a3a3a3a3-0000-4000-8000-0000000000e2', 'a2a2a2a2-0000-4000-8000-0000000000e1', 1, 'old two', '[{"key":"A","text":"a"}]', 'A');

-- ===== failures leave everything as it was ======================================================================================
set local role service_role;
select throws_ok($$ select public.training_import_exam('a1a1a1a1-0000-4000-8000-0000000000e1', 95, 5, 3, null, 'always', '[]'::jsonb) $$,
  'P0001', null, 'an empty question list is refused');
select throws_ok($$ select public.training_import_exam('a1a1a1a1-0000-4000-8000-0000000000e1', 95, 5, 3, null, 'always', '[{"stem":"x","options":[],"correct_key":null}]'::jsonb) $$,
  '23502', null, 'a question the table rejects (null correct_key) is refused');
reset role;
select is((select pass_pct from public.training_exams where id = 'a2a2a2a2-0000-4000-8000-0000000000e1'), 70, 'a refused import leaves the saved settings unchanged');
select is((select count(*)::int from public.training_exam_questions where exam_id = 'a2a2a2a2-0000-4000-8000-0000000000e1' and active), 2, 'a refused import leaves the old bank active');

-- ===== allow: the service role swaps the bank ===================================================================================
set local role service_role;
select is(public.training_import_exam('a1a1a1a1-0000-4000-8000-0000000000e1', 90, 3, 2, 600, 'never',
  '[{"stem":"new one","options":[{"key":"A","text":"a"},{"key":"B","text":"b"}],"correct_key":"B","hint":"think"},{"stem":"new two","options":[{"key":"A","text":"a"}],"correct_key":"A","explanation":"why"}]'::jsonb),
  2, 'the import returns the number of questions imported');
reset role;
select is((select count(*)::int from public.training_exams where module_id = 'a1a1a1a1-0000-4000-8000-0000000000e1'), 1, 'the exam is updated in place (one row per module)');
select is((select pass_pct from public.training_exams where id = 'a2a2a2a2-0000-4000-8000-0000000000e1'), 90, 'the settings are saved');
select is((select count(*)::int from public.training_exam_questions where id in ('a3a3a3a3-0000-4000-8000-0000000000e1', 'a3a3a3a3-0000-4000-8000-0000000000e2') and not active), 2, 'the old questions are kept (same ids), inactive');
select is((select array_agg(stem order by position) from public.training_exam_questions where exam_id = 'a2a2a2a2-0000-4000-8000-0000000000e1' and active), array['new one', 'new two'], 'the new questions are the only active ones, in order');
select is((select hint from public.training_exam_questions where stem = 'new one'), 'think', 'hint is carried');

-- ===== grants ===================================================================================================================
select is(has_function_privilege('service_role', 'public.training_import_exam(uuid,integer,integer,integer,integer,text,jsonb)', 'EXECUTE'), true, 'service_role may execute');
select is(has_function_privilege('authenticated', 'public.training_import_exam(uuid,integer,integer,integer,integer,text,jsonb)', 'EXECUTE')
          or has_function_privilege('anon', 'public.training_import_exam(uuid,integer,integer,integer,integer,text,jsonb)', 'EXECUTE')
          or exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.training_import_exam(uuid,integer,integer,integer,integer,text,jsonb)'::regprocedure and a.grantee = 0), false,
          'neither authenticated, anon nor PUBLIC may execute');
set local role authenticated;
select throws_ok($$ select public.training_import_exam(null, 80, 1, 3, null, 'always', '[]'::jsonb) $$, '42501', null, 'authenticated is refused (42501)');
set local role anon;
select throws_ok($$ select public.training_import_exam(null, 80, 1, 3, null, 'always', '[]'::jsonb) $$, '42501', null, 'anon is refused (42501)');
reset role;

select * from finish();
rollback;
