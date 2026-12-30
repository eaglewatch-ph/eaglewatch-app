-- client_requirements (migrations 20270328100000 / 100100 / 100200), executed as the real session roles (set local role + request.jwt.claims).
-- Run by `supabase test db` (scripts/verify.mjs db step). Synthetic fixtures only; everything rolls back.
--   * save_client_requirements is the only session writer: a Clients editor saves; view-only, edit-without-view, supervisor and inactive are refused
--   * a stale version writes nothing; matching active detachments of that client follow, the rest keep their own value
--   * the uniform default follows a rename / undo of the uniform list; a client whose requirements are inherited cannot be deleted
begin;
create extension if not exists pgtap with schema extensions;
select plan(24);

insert into auth.users (id, email, aud, role) values
  ('f7000000-0000-4000-8000-000000000001', 'pgtap-cr-edit@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f7000000-0000-4000-8000-000000000002', 'pgtap-cr-viewonly@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f7000000-0000-4000-8000-000000000003', 'pgtap-cr-noview@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f7000000-0000-4000-8000-000000000004', 'pgtap-cr-sup@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f7000000-0000-4000-8000-000000000005', 'pgtap-cr-inact@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'] where id = 'f7000000-0000-4000-8000-000000000001';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting'] where id = 'f7000000-0000-4000-8000-000000000002';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['hr'] where id = 'f7000000-0000-4000-8000-000000000003';
update public.profiles set roles = array['supervisor'], status = 'active', admin_classifications = array['deployment'] where id = 'f7000000-0000-4000-8000-000000000004';
update public.profiles set roles = array['admin','super_admin'], status = 'inactive' where id = 'f7000000-0000-4000-8000-000000000005';
delete from public.admin_section_restrictions where section_key = 'clients';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'clients', 'write'), ('hr', 'clients', 'read');

insert into public.clients (id, name) values
  ('c7000000-0000-4000-8000-000000000001', 'pgTAP CR client A'), ('c7000000-0000-4000-8000-000000000002', 'pgTAP CR client B'),
  ('c7000000-0000-4000-8000-000000000003', 'pgTAP CR client C');
-- D1 holds client A's values (other case and spacing), D2 differs, D3 is another client's, D4 and D5 are terminated
insert into public.detachments (id, name, area, city, client_id, start_date, ojt_days, ojt_allowance, additional_req, final_interview_by,
    min_years_experience, height_req, lady_guard_required, lg_height_req, education_req, uniform_type, iot_required, ppe_exposed) values
  ('d7000000-0000-4000-8000-000000000001', 'pgTAP CR D1', 'NCR', 'Pgtap City', 'c7000000-0000-4000-8000-000000000001', '2025-01-01',
   3, true, '  Client   HR ', 'pgTAP Interviewer', 1, '5''6', true, '5''3', 'HS', 'pgTAP Type A', false, false);
insert into public.detachments (id, name, area, city, client_id, start_date, status, ojt_days, lady_guard_required, lg_height_req) values
  ('d7000000-0000-4000-8000-000000000002', 'pgTAP CR D2', 'NCR', 'Pgtap City', 'c7000000-0000-4000-8000-000000000001', '2025-01-01', 'single_post', 5, true, '5''9');
insert into public.detachments (id, name, area, city, client_id, start_date, ojt_days, uniform_type) values
  ('d7000000-0000-4000-8000-000000000003', 'pgTAP CR D3', 'NCR', 'Pgtap City', 'c7000000-0000-4000-8000-000000000002', '2025-01-01', 3, 'pgTAP Type A');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date, ojt_days) values
  ('d7000000-0000-4000-8000-000000000004', 'pgTAP CR D4', 'NCR', 'Pgtap City', 'c7000000-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2025-06-30', 3),
  ('d7000000-0000-4000-8000-000000000005', 'pgTAP CR D5', 'NCR', 'Pgtap City', 'c7000000-0000-4000-8000-000000000003', '2025-01-01', 'terminated', '2025-06-30', null);

-- the function takes all 12 columns; vals() is client A's requirements with overrides
create function pg_temp.vals(p jsonb default '{}') returns jsonb language sql as $f$
  select jsonb_build_object('ojt_days', 3, 'ojt_allowance', true, 'additional_req', 'client hr', 'final_interview_by', null,
    'min_years_experience', 1, 'height_req', '5''6', 'lady_guard_required', true, 'lg_height_req', '5''3', 'education_req', '   ',
    'uniform_type', 'pgTAP Type A', 'iot_required', null, 'ppe_exposed', false) || p
$f$;
grant execute on function pg_temp.vals(jsonb) to public;

-- ---- allow: a Clients editor
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f7000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is(public.save_client_requirements('c7000000-0000-4000-8000-000000000001', 0, pg_temp.vals(), false) - 'followed',
  '{"conflict":false,"version":1,"followed_ids":[]}'::jsonb, 'a Clients editor creates a client''s requirements (expected version 0 gives version 1)');
select is(public.save_client_requirements('c7000000-0000-4000-8000-000000000001', 1, pg_temp.vals(), true) - 'followed',
  '{"conflict":false,"version":2,"followed_ids":["d7000000-0000-4000-8000-000000000001"]}'::jsonb, 'saving again with 1 gives version 2 and names the detachment that now follows');
reset role;

-- ---- follow
select is((select jsonb_strip_nulls(to_jsonb(s)) from (select ojt_days, ojt_allowance, additional_req, final_interview_by, min_years_experience, height_req,
      lady_guard_required, lg_height_req, education_req, uniform_type, iot_required, ppe_exposed
    from public.detachments where id = 'd7000000-0000-4000-8000-000000000001') s),
  '{"final_interview_by":"pgTAP Interviewer","education_req":"HS","iot_required":false}'::jsonb,
  'every value equal to the client''s became NULL; a blank client unit cleared nothing');
select is((select string_agg(concat_ws('/', name, ojt_days, lady_guard_required, lg_height_req, uniform_type), ';' order by id)
    from public.detachments where id in ('d7000000-0000-4000-8000-000000000002', 'd7000000-0000-4000-8000-000000000003', 'd7000000-0000-4000-8000-000000000004')),
  'pgTAP CR D2/5/t/5''9;pgTAP CR D3/3/pgTAP Type A;pgTAP CR D4/3',
  'another value, the same lady flag at another height, another client and a terminated site are untouched');

-- ---- deny: the function
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f7000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select throws_ok($$ select public.save_client_requirements('c7000000-0000-4000-8000-000000000002', 0, pg_temp.vals(), false) $$, '42501', null, 'a view-only admin cannot save');
select is((select count(*)::int from public.client_requirements where client_id = 'c7000000-0000-4000-8000-000000000001'), 1, 'a view-only admin can read a client''s requirements');
select set_config('request.jwt.claims', '{"sub":"f7000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select throws_ok($$ select public.save_client_requirements('c7000000-0000-4000-8000-000000000002', 0, pg_temp.vals(), false) $$, '42501', null, 'an admin who can edit Clients but not view them cannot save');
select set_config('request.jwt.claims', '{"sub":"f7000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select throws_ok($$ select public.save_client_requirements('c7000000-0000-4000-8000-000000000002', 0, pg_temp.vals(), false) $$, '42501', null, 'a supervisor cannot save');
select is((select count(*)::int from public.client_requirements), 0, 'a supervisor sees no client requirements');
select set_config('request.jwt.claims', '{"sub":"f7000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select throws_ok($$ select public.save_client_requirements('c7000000-0000-4000-8000-000000000002', 0, pg_temp.vals(), false) $$, '42501', null, 'an inactive admin cannot save');

-- ---- deny: direct writes (even the editor) and anon
select set_config('request.jwt.claims', '{"sub":"f7000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ insert into public.client_requirements (client_id) values ('c7000000-0000-4000-8000-000000000002') $$, '42501', null, 'a session cannot INSERT directly');
select throws_ok($$ update public.client_requirements set ojt_days = 9 where client_id = 'c7000000-0000-4000-8000-000000000001' $$, '42501', null, 'a session cannot UPDATE directly');
reset role;
set local role anon;
select throws_ok($$ select 1 from public.client_requirements $$, '42501', null, 'anon cannot read client requirements');
reset role;

-- ---- LG height sent with the flag No
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f7000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select public.save_client_requirements('c7000000-0000-4000-8000-000000000001', 2, pg_temp.vals('{"lady_guard_required":false}'), false);
select is((select concat_ws('/', version, lady_guard_required, coalesce(lg_height_req, 'no height')) from public.client_requirements where client_id = 'c7000000-0000-4000-8000-000000000001'),
  '3/f/no height', 'a height sent with lady guard No is stored as NULL');

-- ---- stale version
select is(public.save_client_requirements('c7000000-0000-4000-8000-000000000001', 2, pg_temp.vals('{"ojt_days":5,"uniform_type":"pgTAP Never Listed"}'), true),
  '{"conflict":true}'::jsonb, 'a save with an old version is a conflict');
reset role;
select is((select concat_ws('/', version, ojt_days, uniform_type) from public.client_requirements where client_id = 'c7000000-0000-4000-8000-000000000001'),
  '3/3/pgTAP Type A', 'the conflict left the row unchanged');
select is((select ojt_days from public.detachments where id = 'd7000000-0000-4000-8000-000000000002'), 5, 'the conflict made no detachment follow');
select is((select count(*)::int from public.option_list_values where list_key = 'uniform_type' and label = 'pgTAP Never Listed'), 0,
  'the conflict did not add its new uniform label to the list');

-- ---- uniform rename and undo
select set_config('pgtap.cr_change', public.option_list_rename('uniform_type',
  (select id from public.option_list_values where list_key = 'uniform_type' and label = 'pgTAP Type A'), 'pgTAP Type A2', 'f7000000-0000-4000-8000-000000000001') ->> 'change_id', true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f7000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is(public.save_client_requirements('c7000000-0000-4000-8000-000000000001', 3, pg_temp.vals(), false),
  '{"conflict":true}'::jsonb, 'a uniform rename bumps the version, so a save opened before it is a conflict');
reset role;
select is((select uniform_type from public.client_requirements where client_id = 'c7000000-0000-4000-8000-000000000001')
    || ' / ' || (select uniform_type from public.detachments where id = 'd7000000-0000-4000-8000-000000000003'),
  'pgTAP Type A2 / pgTAP Type A2', 'a rename moves the client default and the detachment');
select is((select usage::int from public.option_list_usage('uniform_type') where label = 'pgTAP Type A2')
    || '/' || public._option_list_usage_of('uniform_type', array['pgtap type a2']),
  '2/2', 'the list and the delete check both count the client default and the detachment');
select set_config('pgtap.cr_undo', public.option_list_undo(current_setting('pgtap.cr_change')::bigint, 'f7000000-0000-4000-8000-000000000001')::text, true);
select is((select uniform_type from public.client_requirements where client_id = 'c7000000-0000-4000-8000-000000000001')
    || ' / ' || (select uniform_type from public.detachments where id = 'd7000000-0000-4000-8000-000000000003'),
  'pgTAP Type A / pgTAP Type A', 'undo brings both back');

-- ---- delete guard
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f7000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ delete from public.clients where id = 'c7000000-0000-4000-8000-000000000001' $$, 'P0001', 'client_has_requirements',
  'a client with requirements and an active detachment cannot be deleted');
select public.save_client_requirements('c7000000-0000-4000-8000-000000000003', 0, pg_temp.vals(), false);
delete from public.clients where id = 'c7000000-0000-4000-8000-000000000003';
reset role;
select is((select count(*)::int from public.clients where id = 'c7000000-0000-4000-8000-000000000003')
    + (select count(*)::int from public.client_requirements where client_id = 'c7000000-0000-4000-8000-000000000003'), 0,
  'with no active detachment the client is deleted, and its requirements with it');

select * from finish();
rollback;
